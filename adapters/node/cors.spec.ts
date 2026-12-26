/**
 * Node adapter 的 CORS 行為：起真 http 伺服器，以 fetch 檢查 /presence 與 /turn-token 的預檢與回應標頭。
 */
import { ed25519 } from '@noble/curves/ed25519.js';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CORS_PREFLIGHT_MAX_AGE_SEC,
  PRESENCE_MAX_BODY_BYTES,
  TURN_TOKEN_PURPOSE,
} from '../../core/constants';
import { buildRegisterProof, type Signature } from '../../core/protocol';
import { makeIdentity } from '../../core/test-support';
import { readConfig, type ServerConfig } from './config';
import { createServer, type RunningServer } from './server';

const SCOPE = 'room:123e4567-e89b-42d3-a456-426614174000';
const TURN = { turnSharedSecret: 'test-shared-secret', turnUrls: ['turn:turn.example.org:3478'] };

const running: RunningServer[] = [];

afterEach(async () => {
  while (running.length > 0) await running.pop()?.close();
});

async function start(overrides: Partial<ServerConfig> = {}): Promise<string> {
  const server = createServer({ ...readConfig({}), port: 0, ...overrides });
  running.push(server);
  return `http://127.0.0.1:${await server.ready}`;
}

function post(base: string, path: string, body: unknown): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function turnBody(): Promise<unknown> {
  const identity = makeIdentity(71);
  const proof = await buildRegisterProof(
    identity.peerId,
    TURN_TOKEN_PURPOSE,
    (message) => ed25519.sign(message, identity.privateKey) as Signature,
    Date.now(),
  );
  return { peerId: identity.peerId, proof };
}

const presenceBody = { queries: [{ room: SCOPE, peerId: makeIdentity(72).peerId }] };

function expectCorsHeader(response: Response): void {
  expect(response.headers.get('access-control-allow-origin')).toBe('*');
  expect(response.headers.get('access-control-allow-credentials')).toBeNull();
}

describe('Node CORS', () => {
  it.each([
    ['/presence', {}],
    ['/turn-token', TURN],
    ['/turn-token', {}],
  ])('answers an OPTIONS preflight on %s with 204', async (path, overrides) => {
    const base = await start(overrides);
    const response = await fetch(`${base}${path}`, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://player.example',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type',
      },
    });
    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    expect(response.headers.get('access-control-allow-methods')).toBe('POST, OPTIONS');
    expect(response.headers.get('access-control-allow-headers')).toBe('content-type');
    expect(response.headers.get('access-control-max-age')).toBe(String(CORS_PREFLIGHT_MAX_AGE_SEC));
    expect(response.headers.get('access-control-allow-credentials')).toBeNull();
  });

  it('does not count a preflight against the presence window', async () => {
    const base = await start({ presenceRateLimitPerMin: 1 });
    for (let index = 0; index < 3; index += 1)
      expect((await fetch(`${base}/presence`, { method: 'OPTIONS' })).status).toBe(204);
    expect((await post(base, '/presence', presenceBody)).status).toBe(200);
  });

  it('adds the CORS header to presence answers, errors and rate limits', async () => {
    const base = await start({ presenceRateLimitPerMin: 1 });
    const statuses: number[] = [];
    for (const response of [
      await post(base, '/presence', presenceBody),
      await post(base, '/presence', presenceBody),
      await post(base, '/presence', '{'),
      await post(base, '/presence', ' '.repeat(PRESENCE_MAX_BODY_BYTES + 1)),
      await fetch(`${base}/presence`),
    ]) {
      statuses.push(response.status);
      expectCorsHeader(response);
    }
    expect(statuses).toEqual([200, 429, 400, 413, 404]);
  });

  it('adds the CORS header to TURN tokens and errors', async () => {
    const base = await start({ ...TURN, rateLimitPerMin: 1 });
    const statuses: number[] = [];
    for (const response of [
      await post(base, '/turn-token', await turnBody()),
      await post(base, '/turn-token', await turnBody()),
      await post(base, '/turn-token', '{'),
      await fetch(`${base}/turn-token`),
    ]) {
      statuses.push(response.status);
      expectCorsHeader(response);
    }
    expect(statuses).toEqual([200, 429, 400, 404]);
  });

  it('adds the CORS header to the 404 of an unconfigured TURN endpoint', async () => {
    const base = await start();
    const response = await post(base, '/turn-token', await turnBody());
    expect(response.status).toBe(404);
    expectCorsHeader(response);
  });

  it.each(['/ws', '/other'])('keeps OPTIONS on %s as 404 without CORS headers', async (path) => {
    const base = await start();
    const response = await fetch(`${base}${path}`, { method: 'OPTIONS' });
    expect(response.status).toBe(404);
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
  });
});
