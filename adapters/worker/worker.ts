import { PRESENCE_MAX_BODY_BYTES } from '../../core/constants';
import { CORS_PATHS, CORS_PREFLIGHT_HEADERS, CORS_RESPONSE_HEADERS } from '../../core/cors';
import { parsePresenceRequest, type PresenceQuery } from '../../core/presence';
import { isSignalingScope } from '../../core/protocol';
import { AdmissionLimiterDurableObject } from './admission-object';
import type { DurableObjectNamespace, WorkerEnv } from './env';
import {
  createInternalAuthToken,
  INTERNAL_AUTH_HEADER,
  opaqueBucket,
  PRESENCE_BUCKET_PREFIX,
} from './rate-limit';
import { RoomDurableObject } from './room-object';
import { TokenIssuerDurableObject } from './token-object';

const MAX_TURN_BODY_BYTES = 4_096;
const INTERNAL_TIME_HEADER = 'x-open4wd-internal-time';

function json(status: number, body: unknown): Response {
  return Response.json(body, { status });
}

async function admission(
  env: WorkerEnv,
  bucket: string,
  now: number,
): Promise<'allowed' | 'denied' | 'unavailable'> {
  const secret = env.INTERNAL_HMAC_SECRET;
  const namespace = env.ADMISSION;
  if (secret === undefined || secret === '' || namespace === undefined) return 'unavailable';
  const request = new Request('https://internal/consume', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [INTERNAL_AUTH_HEADER]: await createInternalAuthToken({
        secret,
        purpose: 'admission',
        bucket,
        now,
      }),
      [INTERNAL_TIME_HEADER]: String(now),
    },
    body: JSON.stringify({ bucket }),
  });
  const response = await namespace.getByName(bucket).fetch(request);
  if (!response.ok) return 'unavailable';
  try {
    const body = (await response.json()) as { allowed?: unknown };
    return body.allowed === true ? 'allowed' : 'denied';
  } catch {
    return 'unavailable';
  }
}

/**
 * 邊讀邊累計請求本文的位元組數，超過 maxBytes 即取消讀取並回傳 null；沒有本文時回傳空字串。
 * 與 Node adapter 相同，只依實際收到的位元組判斷，不看 Content-Length。
 */
async function readBoundedText(request: Request, maxBytes: number): Promise<string | null> {
  const reader = request.body?.getReader();
  if (reader === undefined) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/** 複製回應並加上 CORS 回應標頭；內部物件回傳的回應標頭不可改，所以先複製。 */
function withCors(response: Response): Response {
  const copy = new Response(response.body, response);
  for (const [name, value] of Object.entries(CORS_RESPONSE_HEADERS)) copy.headers.set(name, value);
  return copy;
}

function clientIp(request: Request): string | null {
  const value = request.headers.get('CF-Connecting-IP');
  return value === null || value.trim() === '' ? null : value.trim();
}

async function routeWebSocket(request: Request, env: WorkerEnv, now: number): Promise<Response> {
  const url = new URL(request.url);
  const scope = url.searchParams.get('room');
  const ip = clientIp(request);
  if (
    request.method !== 'GET' ||
    request.headers.get('Upgrade')?.toLowerCase() !== 'websocket' ||
    scope === null ||
    !isSignalingScope(scope)
  )
    return json(400, { error: 'invalid-websocket-request' });
  if (ip === null) return json(403, { error: 'client-ip-unavailable' });
  if (
    env.INTERNAL_HMAC_SECRET === undefined ||
    env.INTERNAL_HMAC_SECRET === '' ||
    env.ROOMS === undefined
  )
    return json(503, { error: 'not-configured' });

  const bucket = await opaqueBucket(env.INTERNAL_HMAC_SECRET, 'ip', ip);
  const admitted = await admission(env, bucket, now);
  if (admitted === 'denied') return json(429, { error: 'rate-limited' });
  if (admitted === 'unavailable') return json(503, { error: 'admission-unavailable' });
  return env.ROOMS.getByName(scope).fetch(request);
}

async function routeTurnToken(request: Request, env: WorkerEnv, now: number): Promise<Response> {
  if (
    env.INTERNAL_HMAC_SECRET === undefined ||
    env.INTERNAL_HMAC_SECRET === '' ||
    env.TURN_SHARED_SECRET === undefined ||
    env.TURN_SHARED_SECRET === '' ||
    env.TURN_URLS === undefined ||
    env.TURN_URLS.trim() === '' ||
    env.TOKEN_ISSUERS === undefined
  )
    return json(404, { error: 'not-found' });
  const ip = clientIp(request);
  if (ip === null) return json(403, { error: 'client-ip-unavailable' });

  const text = await readBoundedText(request, MAX_TURN_BODY_BYTES);
  if (text === null) return json(413, { error: 'body-too-large' });
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return json(400, { error: 'invalid-request' });
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    Array.isArray(parsed) ||
    Object.keys(parsed).length !== 2 ||
    !Object.hasOwn(parsed, 'peerId') ||
    !Object.hasOwn(parsed, 'proof') ||
    typeof (parsed as Record<string, unknown>)['peerId'] !== 'string' ||
    typeof (parsed as Record<string, unknown>)['proof'] !== 'object' ||
    (parsed as Record<string, unknown>)['proof'] === null
  )
    return json(400, { error: 'invalid-request' });

  const publicBody = parsed as { peerId: string; proof: unknown };
  const ipBucket = await opaqueBucket(env.INTERNAL_HMAC_SECRET, 'ip', ip);
  // IP limiter 與 peer-sharded issuer 分離：多 PeerId 仍共用同一 opaque IP bucket。
  const admitted = await admission(env, `turn:${ipBucket}`, now);
  if (admitted === 'denied') return json(429, { error: 'rate-limited' });
  if (admitted === 'unavailable') return json(503, { error: 'admission-unavailable' });

  const peerBucket = await opaqueBucket(env.INTERNAL_HMAC_SECRET, 'peer', publicBody.peerId);
  const internal = new Request('https://internal/issue', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [INTERNAL_AUTH_HEADER]: await createInternalAuthToken({
        secret: env.INTERNAL_HMAC_SECRET,
        purpose: 'turn-token',
        bucket: ipBucket,
        now,
      }),
      [INTERNAL_TIME_HEADER]: String(now),
    },
    body: JSON.stringify({ ...publicBody, bucket: ipBucket }),
  });
  return env.TOKEN_ISSUERS.getByName(peerBucket).fetch(internal);
}

/** 以內部 presence 權杖向 scope 對應的房間物件查詢單一 PeerId；回應不合格式時回傳 null。 */
async function askRoom(
  rooms: DurableObjectNamespace,
  secret: string,
  query: PresenceQuery,
  now: number,
): Promise<boolean | null> {
  const internal = new Request(`https://internal/presence?room=${encodeURIComponent(query.room)}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      [INTERNAL_AUTH_HEADER]: await createInternalAuthToken({
        secret,
        purpose: 'presence',
        bucket: query.room,
        now,
      }),
      [INTERNAL_TIME_HEADER]: String(now),
    },
    body: JSON.stringify({ peerId: query.peerId }),
  });
  try {
    // 房間物件的錯誤回應不帶布林 present，與無法解析的本文同樣視為沒有回答。
    const response = await rooms.getByName(query.room).fetch(internal);
    const body = (await response.json()) as { present?: unknown } | null;
    return typeof body?.present === 'boolean' ? body.present : null;
  } catch {
    return null;
  }
}

/**
 * POST /presence：檢查請求體大小與格式後，以 presence: 前綴的 IP bucket 准入一次，再同時向各房間物件
 * 查詢，回傳與 queries 同序的布林陣列；任一房間沒有回答時整筆回 503。
 */
async function routePresence(request: Request, env: WorkerEnv, now: number): Promise<Response> {
  const secret = env.INTERNAL_HMAC_SECRET;
  const rooms = env.ROOMS;
  if (secret === undefined || secret === '' || rooms === undefined)
    return json(503, { error: 'not-configured' });
  const ip = clientIp(request);
  if (ip === null) return json(403, { error: 'client-ip-unavailable' });

  const text = await readBoundedText(request, PRESENCE_MAX_BODY_BYTES);
  if (text === null) return json(413, { error: 'body-too-large' });
  const queries = parsePresenceRequest(text);
  if (queries === null) return json(400, { error: 'invalid-request' });

  const ipBucket = await opaqueBucket(secret, 'ip', ip);
  const admitted = await admission(env, `${PRESENCE_BUCKET_PREFIX}${ipBucket}`, now);
  if (admitted === 'denied') return json(429, { error: 'rate-limited' });
  if (admitted === 'unavailable') return json(503, { error: 'admission-unavailable' });

  const answers = await Promise.all(queries.map((query) => askRoom(rooms, secret, query, now)));
  if (answers.some((answer) => answer === null))
    return json(503, { error: 'presence-unavailable' });
  return json(200, { present: answers });
}

/**
 * 處理 CORS 路徑：OPTIONS 預檢直接回 204，不經准入、不呼叫任何物件；POST 交給對應路由；
 * 其餘方法回 404。
 */
async function routeCorsPath(
  request: Request,
  env: WorkerEnv,
  now: number,
  pathname: string,
): Promise<Response> {
  if (request.method === 'OPTIONS')
    return new Response(null, { status: 204, headers: CORS_PREFLIGHT_HEADERS });
  if (request.method !== 'POST') return json(404, { error: 'not-found' });
  return pathname === '/presence'
    ? routePresence(request, env, now)
    : routeTurnToken(request, env, now);
}

const worker = {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    const now = Date.now();
    if (url.pathname === '/ws') return routeWebSocket(request, env, now);
    if (CORS_PATHS.has(url.pathname)) {
      // 內部物件請求或本文讀取拋出的例外也回帶 CORS 標頭的 500，與 Node adapter 相同。
      let response: Response;
      try {
        response = await routeCorsPath(request, env, now, url.pathname);
      } catch {
        response = json(500, { error: 'internal-error' });
      }
      return withCors(response);
    }
    return json(404, { error: 'not-found' });
  },
};

export default worker;
export { AdmissionLimiterDurableObject, RoomDurableObject, TokenIssuerDurableObject };
