/**
 * POST /presence 端點的整合測試：起真 http 伺服器，以 WebSocket 完成註冊後用 fetch 查詢。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { PRESENCE_MAX_BODY_BYTES, PRESENCE_MAX_QUERIES } from '../../core/constants';
import { makeIdentity, makeRegisterRaw, type TestIdentity } from '../../core/test-support';
import { readConfig, type ServerConfig } from './config';
import { createServer, type RunningServer } from './server';

const SCOPE_A = 'room:123e4567-e89b-42d3-a456-426614174000';
const SCOPE_B = 'room:123e4567-e89b-42d3-b456-426614174001';

const running: RunningServer[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  while (running.length > 0) await running.pop()?.close();
});

async function start(overrides: Partial<ServerConfig> = {}): Promise<string> {
  const server = createServer({ ...readConfig({}), port: 0, ...overrides });
  running.push(server);
  return `127.0.0.1:${await server.ready}`;
}

function open(address: string, scope: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://${address}/ws?room=${encodeURIComponent(scope)}`);
    sockets.push(socket);
    socket.once('open', () => resolve(socket));
    socket.once('error', reject);
  });
}

async function register(address: string, identity: TestIdentity, scope: string): Promise<void> {
  const socket = await open(address, scope);
  const registered = new Promise<void>((resolve) => {
    socket.on('message', (data) => {
      if ((JSON.parse(data.toString()) as { type?: string }).type === 'room-state') resolve();
    });
  });
  socket.send(await makeRegisterRaw(identity, scope, Date.now()));
  await registered;
}

function postPresence(address: string, body: unknown): Promise<Response> {
  return fetch(`http://${address}/presence`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('Node POST /presence', () => {
  it('answers each query in order with whether that PeerId is registered in that room', async () => {
    const address = await start();
    const host = makeIdentity(61);
    const member = makeIdentity(62);
    await register(address, host, SCOPE_A);
    await register(address, member, SCOPE_A);

    const response = await postPresence(address, {
      queries: [
        { room: SCOPE_A, peerId: host.peerId },
        { room: SCOPE_B, peerId: host.peerId },
        { room: SCOPE_A, peerId: makeIdentity(63).peerId },
        { room: SCOPE_A, peerId: member.peerId },
      ],
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ present: [true, false, false, true] });
  });

  it('does not count a connection that has not registered', async () => {
    const address = await start();
    await open(address, SCOPE_A);
    const response = await postPresence(address, {
      queries: [{ room: SCOPE_A, peerId: makeIdentity(64).peerId }],
    });
    expect(await response.json()).toEqual({ present: [false] });
  });

  it('limits requests per source with a window separate from connections', async () => {
    const address = await start({ presenceRateLimitPerMin: 1, rateLimitPerMin: 1 });
    const body = { queries: [{ room: SCOPE_A, peerId: makeIdentity(65).peerId }] };

    expect((await postPresence(address, body)).status).toBe(200);
    const limited = await postPresence(address, body);
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: 'rate-limited' });
    await expect(open(address, SCOPE_A)).resolves.toBeInstanceOf(WebSocket);
  });

  it.each([
    ['not JSON', '{'],
    ['an invalid scope', { queries: [{ room: 'lobby', peerId: 'peer' }] }],
    [
      'too many queries',
      {
        queries: Array.from({ length: PRESENCE_MAX_QUERIES + 1 }, () => ({
          room: SCOPE_A,
          peerId: 'peer',
        })),
      },
    ],
  ])('returns 400 for %s', async (_name, body) => {
    const address = await start();
    const response = await postPresence(address, body);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'invalid-request' });
  });

  it('returns 400 without consuming the presence window', async () => {
    const address = await start({ presenceRateLimitPerMin: 1 });
    expect((await postPresence(address, '{')).status).toBe(400);
    const valid = await postPresence(address, {
      queries: [{ room: SCOPE_A, peerId: makeIdentity(66).peerId }],
    });
    expect(valid.status).toBe(200);
  });

  it('returns 413 for a body over the presence limit', async () => {
    const address = await start();
    const response = await postPresence(address, ' '.repeat(PRESENCE_MAX_BODY_BYTES + 1));
    expect(response.status).toBe(413);
  });

  it('serves only POST', async () => {
    const address = await start();
    expect((await fetch(`http://${address}/presence`)).status).toBe(404);
  });
});
