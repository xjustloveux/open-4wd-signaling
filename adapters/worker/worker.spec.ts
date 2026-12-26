import { describe, expect, it } from 'vitest';
import {
  CORS_PREFLIGHT_MAX_AGE_SEC,
  PRESENCE_MAX_BODY_BYTES,
  PRESENCE_MAX_QUERIES,
} from '../../core/constants';
import type { DurableObjectNamespace, DurableObjectStub, WorkerEnv } from './env';
import { opaqueBucket, verifyInternalAuthToken, INTERNAL_AUTH_HEADER } from './rate-limit';
import worker from './worker';

const INTERNAL_SECRET = 'internal-hmac-secret';

class CapturingStub implements DurableObjectStub {
  readonly requests: Request[] = [];

  constructor(private readonly response: (request: Request) => Response | Promise<Response>) {}

  fetch(request: Request): Promise<Response> {
    this.requests.push(request);
    return Promise.resolve(this.response(request));
  }
}

class CapturingNamespace implements DurableObjectNamespace {
  readonly names: string[] = [];

  constructor(readonly stub: CapturingStub) {}

  getByName(name: string): DurableObjectStub {
    this.names.push(name);
    return this.stub;
  }
}

const CHUNK_BYTES = 1_024;

/** 每次被讀取就再送出一塊空白、永不結束的請求本文；記錄送出的位元組數與是否被取消。 */
function endlessBody(): {
  body: ReadableStream<Uint8Array>;
  sentBytes: () => number;
  cancelled: () => boolean;
} {
  let sent = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      sent += CHUNK_BYTES;
      controller.enqueue(new Uint8Array(CHUNK_BYTES).fill(0x20));
    },
    cancel() {
      cancelled = true;
    },
  });
  return { body, sentBytes: () => sent, cancelled: () => cancelled };
}

function streamedRequest(path: string, body: ReadableStream<Uint8Array>): Request {
  return new Request(`https://signal.example${path}`, {
    method: 'POST',
    headers: { 'CF-Connecting-IP': '203.0.113.9' },
    body,
    duplex: 'half',
  } as RequestInit);
}

function baseEnv(overrides: Partial<WorkerEnv> = {}): WorkerEnv {
  const room = new CapturingNamespace(new CapturingStub(() => new Response('upgraded')));
  const admission = new CapturingNamespace(
    new CapturingStub(() => Response.json({ allowed: true })),
  );
  const tokens = new CapturingNamespace(
    new CapturingStub(() => Response.json({ credential: 'issued' })),
  );
  return {
    INTERNAL_HMAC_SECRET: INTERNAL_SECRET,
    ROOMS: room,
    ADMISSION: admission,
    TOKEN_ISSUERS: tokens,
    ...overrides,
  };
}

describe('Worker router', () => {
  it('derives admission from CF-Connecting-IP and ignores forwarding headers', async () => {
    const env = baseEnv();
    const response = await worker.fetch(
      new Request('https://signal.example/ws?room=room:123e4567-e89b-42d3-a456-426614174000', {
        headers: {
          Upgrade: 'websocket',
          'CF-Connecting-IP': '203.0.113.9',
          'x-forwarded-for': '198.51.100.7',
          'x-open4wd-admission': 'forged',
        },
      }),
      env,
    );

    expect(response.status).toBe(200);
    const admission = env.ADMISSION as CapturingNamespace;
    expect(admission.stub.requests).toHaveLength(1);
    const forwarded = admission.stub.requests[0]!;
    const body = (await forwarded.clone().json()) as { bucket: string };
    expect(body.bucket).toBe(await opaqueBucket(INTERNAL_SECRET, 'ip', '203.0.113.9'));
    expect(body.bucket).not.toContain('198.51.100.7');
    expect(
      await verifyInternalAuthToken({
        token: forwarded.headers.get(INTERNAL_AUTH_HEADER),
        secret: INTERNAL_SECRET,
        purpose: 'admission',
        bucket: body.bucket,
        now: Number(forwarded.headers.get('x-open4wd-internal-time')),
      }),
    ).toBe(true);
  });

  it('keeps TURN disabled when the private deployment values are absent', async () => {
    const response = await worker.fetch(
      new Request('https://signal.example/turn-token', {
        method: 'POST',
        headers: { 'CF-Connecting-IP': '203.0.113.9' },
        body: '{}',
      }),
      baseEnv(),
    );
    expect(response.status).toBe(404);
  });

  it('routes a configured TURN request by opaque peer shard', async () => {
    const env = baseEnv({
      TURN_SHARED_SECRET: 'turn-secret',
      TURN_URLS: 'turn:turn.example.org:3478',
    });
    const response = await worker.fetch(
      new Request('https://signal.example/turn-token', {
        method: 'POST',
        headers: { 'CF-Connecting-IP': '203.0.113.9' },
        body: JSON.stringify({
          peerId: '12D3KooWtest',
          proof: {
            timestamp: 1_700_000_000_000,
            nonce: '00'.repeat(16),
            signatureHex: '11'.repeat(64),
          },
        }),
      }),
      env,
    );

    expect(response.status).toBe(200);
    const issuers = env.TOKEN_ISSUERS as CapturingNamespace;
    expect(issuers.names).toEqual([await opaqueBucket(INTERNAL_SECRET, 'peer', '12D3KooWtest')]);
    const internalBody = (await issuers.stub.requests[0]!.clone().json()) as {
      bucket: string;
      peerId: string;
    };
    expect(internalBody.peerId).toBe('12D3KooWtest');
    expect(internalBody.bucket).toBe(await opaqueBucket(INTERNAL_SECRET, 'ip', '203.0.113.9'));
  });

  it('stops reading a streamed TURN body once it passes the limit and returns 413', async () => {
    const env = baseEnv({
      TURN_SHARED_SECRET: 'turn-secret',
      TURN_URLS: 'turn:turn.example.org:3478',
    });
    const stream = endlessBody();
    const response = await worker.fetch(streamedRequest('/turn-token', stream.body), env);
    expect(response.status).toBe(413);
    expect(stream.cancelled()).toBe(true);
    expect(stream.sentBytes()).toBeLessThanOrEqual(4_096 + 2 * CHUNK_BYTES);
    expect((env.ADMISSION as CapturingNamespace).stub.requests).toHaveLength(0);
  });
});

describe('Worker CORS', () => {
  const SCOPE = 'room:123e4567-e89b-42d3-a456-426614174000';
  const turnEnv = (overrides: Partial<WorkerEnv> = {}): WorkerEnv =>
    baseEnv({
      TURN_SHARED_SECRET: 'turn-secret',
      TURN_URLS: 'turn:turn.example.org:3478',
      ...overrides,
    });
  const post = (path: string, body: string, headers: Record<string, string> = {}): Request =>
    new Request(`https://signal.example${path}`, {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '203.0.113.9', ...headers },
      body,
    });
  const presenceBody = JSON.stringify({ queries: [{ room: SCOPE, peerId: 'host-a' }] });
  const turnBody = JSON.stringify({
    peerId: '12D3KooWtest',
    proof: { timestamp: 1_700_000_000_000, nonce: '00'.repeat(16), signatureHex: '11'.repeat(64) },
  });
  const denied = {
    ADMISSION: new CapturingNamespace(new CapturingStub(() => Response.json({ allowed: false }))),
  };
  const issuerRejecting = (): CapturingNamespace =>
    new CapturingNamespace(
      new CapturingStub(() => Response.json({ error: 'invalid-proof' }, { status: 403 })),
    );
  const presencePost = (body: string) => () => post('/presence', body);
  const turnPost = (body: string) => () => post('/turn-token', body);
  const get = (path: string) => () => new Request(`https://signal.example${path}`);
  const withoutIp = () =>
    new Request('https://signal.example/presence', { method: 'POST', body: presenceBody });
  const broken = (): CapturingNamespace =>
    new CapturingNamespace(new CapturingStub(() => new Response(null, { status: 500 })));
  const presenceRoom = (): CapturingNamespace =>
    new CapturingNamespace(new CapturingStub(() => Response.json({ present: true })));

  function expectNoObjectRequests(env: WorkerEnv): void {
    for (const namespace of [env.ADMISSION, env.ROOMS, env.TOKEN_ISSUERS])
      expect((namespace as CapturingNamespace).names).toEqual([]);
  }

  it.each(['/presence', '/turn-token'])(
    'answers an OPTIONS preflight on %s with 204 and no object request',
    async (path) => {
      const env = turnEnv();
      const response = await worker.fetch(
        new Request(`https://signal.example${path}`, {
          method: 'OPTIONS',
          headers: {
            Origin: 'https://player.example',
            'Access-Control-Request-Method': 'POST',
            'Access-Control-Request-Headers': 'content-type',
          },
        }),
        env,
      );

      expect(response.status).toBe(204);
      expect(Object.fromEntries(response.headers)).toEqual({
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'POST, OPTIONS',
        'access-control-allow-headers': 'content-type',
        'access-control-max-age': String(CORS_PREFLIGHT_MAX_AGE_SEC),
      });
      expectNoObjectRequests(env);
    },
  );

  it('answers the TURN preflight even when TURN is not configured', async () => {
    const env = baseEnv();
    const response = await worker.fetch(
      new Request('https://signal.example/turn-token', { method: 'OPTIONS' }),
      env,
    );
    expect(response.status).toBe(204);
    expectNoObjectRequests(env);
  });

  it.each([
    ['presence 200', 200, presencePost(presenceBody), () => baseEnv({ ROOMS: presenceRoom() })],
    ['presence 400', 400, presencePost('{'), () => baseEnv()],
    ['presence 413', 413, presencePost(' '.repeat(PRESENCE_MAX_BODY_BYTES + 1)), () => baseEnv()],
    ['presence 403', 403, withoutIp, () => baseEnv()],
    ['presence 429', 429, presencePost(presenceBody), () => baseEnv(denied)],
    [
      'presence 503 admission',
      503,
      presencePost(presenceBody),
      () => baseEnv({ ADMISSION: broken() }),
    ],
    ['presence 503 room', 503, presencePost(presenceBody), () => baseEnv({ ROOMS: broken() })],
    [
      'presence 503 unset',
      503,
      presencePost(presenceBody),
      () => baseEnv({ INTERNAL_HMAC_SECRET: '' }),
    ],
    ['presence GET 404', 404, get('/presence'), () => baseEnv()],
    ['turn 200 from the issuer object', 200, turnPost(turnBody), () => turnEnv()],
    [
      'turn 403 from the issuer object',
      403,
      turnPost(turnBody),
      () => turnEnv({ TOKEN_ISSUERS: issuerRejecting() }),
    ],
    ['turn 404 not configured', 404, turnPost(turnBody), () => baseEnv()],
    ['turn 400', 400, turnPost('{'), () => turnEnv()],
    ['turn 413', 413, turnPost(' '.repeat(4_097)), () => turnEnv()],
    ['turn 429', 429, turnPost(turnBody), () => turnEnv(denied)],
    ['turn GET 404', 404, get('/turn-token'), () => turnEnv()],
  ])('adds the CORS response header to %s', async (_name, status, request, env) => {
    const response = await worker.fetch(request(), env());
    expect(response.status).toBe(status);
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    expect(response.headers.get('access-control-allow-credentials')).toBeNull();
  });

  it('returns a 500 with the CORS header when reading the request body fails', async () => {
    const failing = new ReadableStream<Uint8Array>({
      pull() {
        throw new Error('stream failed');
      },
    });
    const response = await worker.fetch(streamedRequest('/presence', failing), baseEnv());
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'internal-error' });
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('returns a 500 with the CORS header when the admission object request throws', async () => {
    const throwing = new CapturingNamespace(
      new CapturingStub(() => {
        throw new Error('object unavailable');
      }),
    );
    const response = await worker.fetch(
      post('/presence', presenceBody),
      baseEnv({ ADMISSION: throwing }),
    );
    expect(response.status).toBe(500);
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('keeps the issuer response body when adding the header', async () => {
    const response = await worker.fetch(post('/turn-token', turnBody), turnEnv());
    expect(await response.json()).toEqual({ credential: 'issued' });
  });

  it.each([
    ['/ws', 400],
    ['/other', 404],
    ['/', 404],
  ])('leaves OPTIONS on %s without CORS headers', async (path, status) => {
    const response = await worker.fetch(
      new Request(`https://signal.example${path}`, { method: 'OPTIONS' }),
      baseEnv(),
    );
    expect(response.status).toBe(status);
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
  });
});

describe('Worker /presence', () => {
  const SCOPE_A = 'room:123e4567-e89b-42d3-a456-426614174000';
  const SCOPE_B = 'room:123e4567-e89b-42d3-b456-426614174001';
  const online = new Set([`${SCOPE_A} host-a`]);

  function presenceEnv(overrides: Partial<WorkerEnv> = {}): WorkerEnv {
    const rooms = new CapturingNamespace(
      new CapturingStub(async (request) => {
        const scope = new URL(request.url).searchParams.get('room');
        const { peerId } = (await request.clone().json()) as { peerId: string };
        return Response.json({ present: online.has(`${scope} ${peerId}`) });
      }),
    );
    return baseEnv({ ROOMS: rooms, ...overrides });
  }

  function presenceRequest(body: unknown, headers: Record<string, string> = {}): Request {
    return new Request('https://signal.example/presence', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '203.0.113.9', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  }

  const twoRooms = {
    queries: [
      { room: SCOPE_A, peerId: 'host-a' },
      { room: SCOPE_B, peerId: 'host-b' },
    ],
  };

  it('answers each query in order from the room object named by its scope', async () => {
    const env = presenceEnv();
    const response = await worker.fetch(presenceRequest(twoRooms), env);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ present: [true, false] });
    expect([...(env.ROOMS as CapturingNamespace).names].sort()).toEqual([SCOPE_A, SCOPE_B]);
  });

  it('signs each room request with the presence purpose bound to its scope', async () => {
    const env = presenceEnv();
    await worker.fetch(presenceRequest(twoRooms), env);

    const requests = (env.ROOMS as CapturingNamespace).stub.requests;
    expect(requests).toHaveLength(2);
    for (const scope of [SCOPE_A, SCOPE_B]) {
      const request = requests.find(
        (item) => new URL(item.url).searchParams.get('room') === scope,
      )!;
      expect(request.method).toBe('POST');
      expect(new URL(request.url).pathname).toBe('/presence');
      expect(
        await verifyInternalAuthToken({
          token: request.headers.get(INTERNAL_AUTH_HEADER),
          secret: INTERNAL_SECRET,
          purpose: 'presence',
          bucket: scope,
          now: Number(request.headers.get('x-open4wd-internal-time')),
        }),
      ).toBe(true);
    }
  });

  it('consumes a presence bucket that is separate from the connection bucket', async () => {
    const env = presenceEnv();
    await worker.fetch(presenceRequest(twoRooms), env);

    const admission = env.ADMISSION as CapturingNamespace;
    const ipBucket = await opaqueBucket(INTERNAL_SECRET, 'ip', '203.0.113.9');
    expect(admission.stub.requests).toHaveLength(1);
    const body = (await admission.stub.requests[0]!.clone().json()) as { bucket: string };
    expect(body.bucket).toBe(`presence:${ipBucket}`);
    expect(admission.names).toEqual([`presence:${ipBucket}`]);
  });

  it('returns 429 without asking any room when the presence bucket is exhausted', async () => {
    const env = presenceEnv({
      ADMISSION: new CapturingNamespace(new CapturingStub(() => Response.json({ allowed: false }))),
    });
    const response = await worker.fetch(presenceRequest(twoRooms), env);
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: 'rate-limited' });
    expect((env.ROOMS as CapturingNamespace).stub.requests).toHaveLength(0);
  });

  it('returns 503 when admission is unavailable', async () => {
    const env = presenceEnv({
      ADMISSION: new CapturingNamespace(
        new CapturingStub(() => new Response(null, { status: 500 })),
      ),
    });
    const response = await worker.fetch(presenceRequest(twoRooms), env);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'admission-unavailable' });
  });

  it('returns 503 when any room object does not answer', async () => {
    const env = presenceEnv({
      ROOMS: new CapturingNamespace(new CapturingStub(() => new Response(null, { status: 500 }))),
    });
    const response = await worker.fetch(presenceRequest(twoRooms), env);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'presence-unavailable' });
  });

  it('returns 503 when a room object answers with a malformed body', async () => {
    const env = presenceEnv({
      ROOMS: new CapturingNamespace(new CapturingStub(() => Response.json({ present: 'yes' }))),
    });
    const response = await worker.fetch(presenceRequest(twoRooms), env);
    expect(response.status).toBe(503);
  });

  it.each([
    ['not JSON', '{'],
    ['an invalid scope', { queries: [{ room: 'lobby', peerId: 'host-a' }] }],
    [
      'too many queries',
      { queries: Array.from({ length: PRESENCE_MAX_QUERIES + 1 }, () => twoRooms.queries[0]) },
    ],
  ])('returns 400 for %s without consuming admission', async (_name, body) => {
    const env = presenceEnv();
    const response = await worker.fetch(presenceRequest(body), env);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid-request' });
    expect((env.ADMISSION as CapturingNamespace).stub.requests).toHaveLength(0);
  });

  it('returns 413 for a body over the presence limit', async () => {
    const env = presenceEnv();
    const response = await worker.fetch(
      presenceRequest(' '.repeat(PRESENCE_MAX_BODY_BYTES + 1)),
      env,
    );
    expect(response.status).toBe(413);
    expect((env.ADMISSION as CapturingNamespace).stub.requests).toHaveLength(0);
  });

  it('stops reading a streamed body once it passes the limit and returns 413', async () => {
    const env = presenceEnv();
    const stream = endlessBody();
    const response = await worker.fetch(streamedRequest('/presence', stream.body), env);
    expect(response.status).toBe(413);
    expect(stream.cancelled()).toBe(true);
    expect(stream.sentBytes()).toBeLessThanOrEqual(PRESENCE_MAX_BODY_BYTES + 2 * CHUNK_BYTES);
    expect((env.ADMISSION as CapturingNamespace).stub.requests).toHaveLength(0);
  });

  it('returns 400 for a POST without a body', async () => {
    const response = await worker.fetch(
      new Request('https://signal.example/presence', {
        method: 'POST',
        headers: { 'CF-Connecting-IP': '203.0.113.9' },
      }),
      presenceEnv(),
    );
    expect(response.status).toBe(400);
  });

  it('accepts a body of exactly the limit', async () => {
    const body = JSON.stringify(twoRooms);
    const response = await worker.fetch(
      presenceRequest(body + ' '.repeat(PRESENCE_MAX_BODY_BYTES - body.length)),
      presenceEnv(),
    );
    expect(response.status).toBe(200);
  });

  it('returns 403 without a client IP', async () => {
    const response = await worker.fetch(
      new Request('https://signal.example/presence', {
        method: 'POST',
        body: JSON.stringify(twoRooms),
      }),
      presenceEnv(),
    );
    expect(response.status).toBe(403);
  });

  it('returns 503 when the internal secret or room binding is absent', async () => {
    for (const overrides of [{ INTERNAL_HMAC_SECRET: '' }, { ROOMS: undefined }]) {
      const response = await worker.fetch(presenceRequest(twoRooms), presenceEnv(overrides));
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: 'not-configured' });
    }
  });

  it('serves only POST', async () => {
    const response = await worker.fetch(
      new Request('https://signal.example/presence', {
        headers: { 'CF-Connecting-IP': '203.0.113.9' },
      }),
      presenceEnv(),
    );
    expect(response.status).toBe(404);
  });
});
