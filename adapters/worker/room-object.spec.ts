import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ERR_PEER_TIMEOUT,
  ERR_REGISTER_TIMEOUT,
  ERR_ROOM_FULL,
  MAX_PEERS,
  MESSAGE_RATE_LIMIT_PER_MIN,
  PEER_TIMEOUT_MS,
  RATE_LIMIT_WINDOW_MS,
  REGISTER_DEADLINE_MS,
} from '../../core/constants';
import { makeIdentity, makeRegisterRaw, makeSignedSignalRaw } from '../../core/test-support';
import type { HibernatableWebSocket, RoomDurableObjectContext, SqlCursor, SqlValue } from './env';
import { createInternalAuthToken, INTERNAL_AUTH_HEADER } from './rate-limit';
import { RoomDurableObject } from './room-object';
import { parseSocketAttachment } from './socket-state';

const NOW = 1_700_000_000_000;
const SCOPE = 'room:123e4567-e89b-42d3-a456-426614174000';

class MemorySocket implements HibernatableWebSocket {
  readonly sent: string[] = [];
  readonly closed: { code: number; reason: string }[] = [];
  private attachment: unknown;

  send(message: string): void {
    this.sent.push(message);
  }

  close(code: number, reason: string): void {
    this.closed.push({ code, reason });
  }

  serializeAttachment(attachment: unknown): void {
    this.attachment = structuredClone(attachment);
  }

  deserializeAttachment(): unknown {
    return structuredClone(this.attachment);
  }
}

class SqliteCursor<T extends Record<string, unknown>> implements SqlCursor<T> {
  constructor(private readonly rows: T[]) {}

  toArray(): T[] {
    return this.rows;
  }
}

class MemoryContext implements RoomDurableObjectContext {
  readonly sockets: MemorySocket[] = [];
  readonly sqlStatements: string[] = [];
  alarmTime: number | null = null;
  private readonly db = new DatabaseSync(':memory:');

  readonly storage = {
    sql: {
      exec: <T extends Record<string, unknown>>(
        query: string,
        ...bindings: SqlValue[]
      ): SqlCursor<T> => {
        this.sqlStatements.push(query.replace(/\s+/g, ' ').trim());
        const statement = this.db.prepare(query);
        const rows =
          statement.columns().length === 0
            ? (statement.run(...bindings), [])
            : statement.all(...bindings);
        return new SqliteCursor(rows as T[]);
      },
    },
    transactionSync: <T>(callback: () => T): T => {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const result = callback();
        this.db.exec('COMMIT');
        return result;
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
    },
    setAlarm: (scheduledTime: number): Promise<void> => {
      this.alarmTime = scheduledTime;
      return Promise.resolve();
    },
  };

  acceptWebSocket(socket: HibernatableWebSocket): void {
    this.sockets.push(socket as MemorySocket);
  }

  getWebSockets(): HibernatableWebSocket[] {
    return [...this.sockets];
  }
}

function messagesOfType(socket: MemorySocket, type: string): Record<string, unknown>[] {
  return socket.sent
    .map((message) => JSON.parse(message) as Record<string, unknown>)
    .filter((wire) => wire['type'] === type);
}

describe('RoomDurableObject', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('upgrades a canonical scope with the hibernation API', async () => {
    const context = new MemoryContext();
    const client = new MemorySocket();
    const server = new MemorySocket();
    class TestResponse {
      readonly status: number;
      readonly webSocket: HibernatableWebSocket | undefined;

      constructor(_body: unknown, init: { status?: number; webSocket?: HibernatableWebSocket }) {
        this.status = init.status ?? 200;
        this.webSocket = init.webSocket;
      }
    }
    class TestWebSocketPair {
      readonly 0 = client;
      readonly 1 = server;
    }
    vi.stubGlobal('Response', TestResponse);
    vi.stubGlobal('WebSocketPair', TestWebSocketPair);

    const object = new RoomDurableObject(context, {}, () => NOW);
    const response = await object.fetch(
      new Request(`https://signal.example/ws?room=${SCOPE}`, {
        headers: { Upgrade: 'websocket' },
      }),
    );

    expect(response.status).toBe(101);
    expect((response as unknown as { webSocket: HibernatableWebSocket }).webSocket).toBe(client);
    expect(context.sockets).toEqual([server]);
    const attachment = parseSocketAttachment(server.deserializeAttachment());
    expect(attachment?.version).toBe(1);
    expect(attachment?.scope).toBe(SCOPE);
    expect(context.alarmTime).toBeGreaterThan(NOW);
  });

  it('rejects a pre-release attachment that lacks the current rate-limit state', () => {
    expect(
      parseSocketAttachment({
        version: 1,
        connId: 'legacy',
        scope: SCOPE,
        peerId: null,
        connectedAt: NOW,
        lastAliveAt: NOW,
      }),
    ).toBeNull();
  });

  it('rejects an unpublished internal candidate version instead of keeping a migration branch', () => {
    expect(
      parseSocketAttachment({
        version: 2,
        connId: 'candidate',
        scope: SCOPE,
        peerId: null,
        connectedAt: NOW,
        lastAliveAt: NOW,
        messageRateCount: 0,
        messageRateWindowStart: NOW,
      }),
    ).toBeNull();
  });

  it('reconstructs registration order and rejects a signal replay after wake', async () => {
    const context = new MemoryContext();
    const alice = makeIdentity(1);
    const bob = makeIdentity(2);
    const charlie = makeIdentity(3);
    const aliceSocket = new MemorySocket();
    const bobSocket = new MemorySocket();

    const first = new RoomDurableObject(context, {}, () => NOW);
    first.acceptSocket(aliceSocket, SCOPE, 'c-alice', NOW);
    first.webSocketMessage(aliceSocket, await makeRegisterRaw(alice, SCOPE, NOW));
    first.acceptSocket(bobSocket, SCOPE, 'c-bob', NOW + 1);
    first.webSocketMessage(bobSocket, await makeRegisterRaw(bob, SCOPE, NOW));

    const offer = await makeSignedSignalRaw({
      identity: alice,
      scope: SCOPE,
      target: bob.peerId,
      message: { type: 'sdp-offer', sdp: 'offer' },
      now: NOW,
      nonceByte: 3,
    });
    first.webSocketMessage(aliceSocket, offer);
    expect(messagesOfType(bobSocket, 'signal-v1')).toHaveLength(1);

    const woken = new RoomDurableObject(context, {}, () => NOW);
    woken.webSocketMessage(aliceSocket, offer);
    expect(messagesOfType(bobSocket, 'signal-v1')).toHaveLength(1);

    const charlieSocket = new MemorySocket();
    woken.acceptSocket(charlieSocket, SCOPE, 'c-charlie', NOW + 2);
    woken.webSocketMessage(charlieSocket, await makeRegisterRaw(charlie, SCOPE, NOW));

    const roomStates = messagesOfType(charlieSocket, 'room-state');
    expect(roomStates.at(-1)?.['payload']).toEqual({
      peers: [alice.peerId, bob.peerId, charlie.peerId],
    });
  });

  it('keeps rooms isolated even when connection ids are identical', async () => {
    const alice = makeIdentity(4);
    const roomA = new RoomDurableObject(new MemoryContext(), {}, () => NOW);
    const roomB = new RoomDurableObject(new MemoryContext(), {}, () => NOW);
    const socketA = new MemorySocket();
    const socketB = new MemorySocket();

    roomA.acceptSocket(socketA, 'room:123e4567-e89b-42d3-a456-426614174000', 'c1', NOW);
    roomB.acceptSocket(socketB, 'room:123e4567-e89b-42d3-b456-426614174001', 'c1', NOW);
    roomA.webSocketMessage(
      socketA,
      await makeRegisterRaw(alice, 'room:123e4567-e89b-42d3-a456-426614174000', NOW),
    );
    roomB.webSocketMessage(
      socketB,
      await makeRegisterRaw(alice, 'room:123e4567-e89b-42d3-b456-426614174001', NOW),
    );

    expect(
      (messagesOfType(socketA, 'room-state').at(-1)?.['payload'] as { peers: string[] }).peers,
    ).toEqual([alice.peerId]);
    expect(
      (messagesOfType(socketB, 'room-state').at(-1)?.['payload'] as { peers: string[] }).peers,
    ).toEqual([alice.peerId]);
  });

  it('rejects a non-canonical scope before accepting the socket', () => {
    const context = new MemoryContext();
    const object = new RoomDurableObject(context, {}, () => NOW);
    const socket = new MemorySocket();

    object.acceptSocket(socket, 'lobby', 'c1', NOW);

    expect(context.sockets).toHaveLength(0);
    expect(socket.closed).toEqual([{ code: 1008, reason: 'register-rejected' }]);
  });

  it('enforces the 64-peer limit through the durable adapter', async () => {
    const context = new MemoryContext();
    const object = new RoomDurableObject(context, {}, () => NOW);

    for (let index = 1; index <= MAX_PEERS; index += 1) {
      const identity = makeIdentity(index);
      const socket = new MemorySocket();
      object.acceptSocket(socket, SCOPE, `c${index}`, NOW);
      object.webSocketMessage(socket, await makeRegisterRaw(identity, SCOPE, NOW));
      expect(socket.closed).toEqual([]);
    }

    const overflowIdentity = makeIdentity(MAX_PEERS + 1);
    const overflowSocket = new MemorySocket();
    object.acceptSocket(overflowSocket, SCOPE, 'overflow', NOW);
    object.webSocketMessage(overflowSocket, await makeRegisterRaw(overflowIdentity, SCOPE, NOW));

    expect(messagesOfType(overflowSocket, 'error').at(-1)?.['payload']).toEqual({
      code: ERR_ROOM_FULL,
    });
    expect(overflowSocket.closed).toEqual([{ code: 1008, reason: ERR_ROOM_FULL }]);
  });

  it('keeps a registered idle peer while the runtime still reports its socket', async () => {
    let clock = NOW;
    const context = new MemoryContext();
    const object = new RoomDurableObject(context, {}, () => clock);
    const identity = makeIdentity(70);
    const socket = new MemorySocket();
    object.acceptSocket(socket, SCOPE, 'c-timeout', clock);
    object.webSocketMessage(socket, await makeRegisterRaw(identity, SCOPE, clock));

    clock += PEER_TIMEOUT_MS + 1;
    object.alarm();

    expect(socket.closed).toEqual([]);
  });

  it('expires a peer after the runtime stops reporting its socket', async () => {
    let clock = NOW;
    const context = new MemoryContext();
    const object = new RoomDurableObject(context, {}, () => clock);
    const identity = makeIdentity(75);
    const socket = new MemorySocket();
    object.acceptSocket(socket, SCOPE, 'c-missing', clock);
    object.webSocketMessage(socket, await makeRegisterRaw(identity, SCOPE, clock));
    context.sockets.length = 0;

    clock += PEER_TIMEOUT_MS + 1;
    object.alarm();

    expect(socket.closed).toEqual([{ code: 1008, reason: ERR_PEER_TIMEOUT }]);
  });

  it('still closes a socket that misses the registration deadline', () => {
    let clock = NOW;
    const context = new MemoryContext();
    const object = new RoomDurableObject(context, {}, () => clock);
    const socket = new MemorySocket();
    object.acceptSocket(socket, SCOPE, 'c-pending', clock);

    clock += REGISTER_DEADLINE_MS + 1;
    object.alarm();

    expect(socket.closed).toEqual([{ code: 1008, reason: ERR_REGISTER_TIMEOUT }]);
  });

  it('persists the pre-parse per-connection message limit across hibernation wake', async () => {
    let clock = NOW;
    const context = new MemoryContext();
    const alice = makeIdentity(71);
    const bob = makeIdentity(72);
    const aliceSocket = new MemorySocket();
    const bobSocket = new MemorySocket();
    const first = new RoomDurableObject(context, {}, () => clock);
    first.acceptSocket(aliceSocket, SCOPE, 'c-rate-alice', clock);
    first.webSocketMessage(aliceSocket, await makeRegisterRaw(alice, SCOPE, clock));
    first.acceptSocket(bobSocket, SCOPE, 'c-rate-bob', clock);
    first.webSocketMessage(bobSocket, await makeRegisterRaw(bob, SCOPE, clock));

    for (let index = 1; index < MESSAGE_RATE_LIMIT_PER_MIN; index += 1)
      first.webSocketMessage(aliceSocket, '{}');

    const woken = new RoomDurableObject(context, {}, () => clock);
    const dropped = await makeSignedSignalRaw({
      identity: alice,
      scope: SCOPE,
      target: bob.peerId,
      message: { type: 'sdp-offer', sdp: 'dropped' },
      now: clock,
      nonceByte: 8,
    });
    woken.webSocketMessage(aliceSocket, dropped);
    expect(messagesOfType(bobSocket, 'signal-v1')).toHaveLength(0);
    expect(aliceSocket.closed).toEqual([]);

    clock += RATE_LIMIT_WINDOW_MS + 1;
    const allowed = await makeSignedSignalRaw({
      identity: alice,
      scope: SCOPE,
      target: bob.peerId,
      message: { type: 'sdp-offer', sdp: 'allowed' },
      now: clock,
      nonceByte: 9,
    });
    woken.webSocketMessage(aliceSocket, allowed);
    expect(messagesOfType(bobSocket, 'signal-v1')).toHaveLength(1);
  });

  it('does not rewrite room_peer while relaying with stable membership', async () => {
    const context = new MemoryContext();
    const alice = makeIdentity(73);
    const bob = makeIdentity(74);
    const aliceSocket = new MemorySocket();
    const bobSocket = new MemorySocket();
    const object = new RoomDurableObject(context, {}, () => NOW);
    object.acceptSocket(aliceSocket, SCOPE, 'c-write-alice', NOW);
    object.webSocketMessage(aliceSocket, await makeRegisterRaw(alice, SCOPE, NOW));
    object.acceptSocket(bobSocket, SCOPE, 'c-write-bob', NOW);
    object.webSocketMessage(bobSocket, await makeRegisterRaw(bob, SCOPE, NOW));
    context.sqlStatements.length = 0;

    object.webSocketMessage(
      aliceSocket,
      await makeSignedSignalRaw({
        identity: alice,
        scope: SCOPE,
        target: bob.peerId,
        message: { type: 'sdp-offer', sdp: 'offer' },
        now: NOW,
        nonceByte: 10,
      }),
    );

    expect(messagesOfType(bobSocket, 'signal-v1')).toHaveLength(1);
    expect(
      context.sqlStatements.filter(
        (statement) =>
          statement.startsWith('DELETE FROM room_peer') ||
          statement.startsWith('INSERT INTO room_peer'),
      ),
    ).toEqual([]);
  });
});

describe('RoomDurableObject presence', () => {
  const INTERNAL_SECRET = 'internal-hmac-secret';
  const env = { INTERNAL_HMAC_SECRET: INTERNAL_SECRET };

  async function presenceRequest(
    peerId: string,
    options: { scope?: string; token?: string; method?: string } = {},
  ): Promise<Request> {
    const scope = options.scope ?? SCOPE;
    return new Request(`https://internal/presence?room=${encodeURIComponent(scope)}`, {
      method: options.method ?? 'POST',
      headers: {
        'content-type': 'application/json',
        [INTERNAL_AUTH_HEADER]:
          options.token ??
          (await createInternalAuthToken({
            secret: INTERNAL_SECRET,
            purpose: 'presence',
            bucket: scope,
            now: NOW,
          })),
      },
      body: JSON.stringify({ peerId }),
    });
  }

  async function roomWithHost(
    context: MemoryContext,
    object = new RoomDurableObject(context, env, () => NOW),
  ): Promise<{
    object: RoomDurableObject;
    host: string;
    member: string;
  }> {
    const host = makeIdentity(51);
    const member = makeIdentity(52);
    const hostSocket = new MemorySocket();
    object.acceptSocket(hostSocket, SCOPE, 'c-host', NOW);
    object.webSocketMessage(hostSocket, await makeRegisterRaw(host, SCOPE, NOW));
    const memberSocket = new MemorySocket();
    object.acceptSocket(memberSocket, SCOPE, 'c-member', NOW);
    object.webSocketMessage(memberSocket, await makeRegisterRaw(member, SCOPE, NOW));
    return { object, host: host.peerId, member: member.peerId };
  }

  it('answers whether the asked PeerId is registered, without the member list', async () => {
    const { object, host, member } = await roomWithHost(new MemoryContext());

    const hostAnswer = await object.fetch(await presenceRequest(host));
    expect(hostAnswer.status).toBe(200);
    expect(await hostAnswer.json()).toEqual({ present: true });
    const memberAnswer = await object.fetch(await presenceRequest(member));
    expect(await memberAnswer.json()).toEqual({ present: true });
    const absent = await object.fetch(await presenceRequest(makeIdentity(53).peerId));
    expect(await absent.json()).toEqual({ present: false });
  });

  it('answers from the state restored after wake', async () => {
    const context = new MemoryContext();
    const { host } = await roomWithHost(context);
    const woken = new RoomDurableObject(context, env, () => NOW);
    expect(await (await woken.fetch(await presenceRequest(host))).json()).toEqual({
      present: true,
    });
  });

  it('does not count a connection that has not registered', async () => {
    const context = new MemoryContext();
    const object = new RoomDurableObject(context, env, () => NOW);
    object.acceptSocket(new MemorySocket(), SCOPE, 'c-pending', NOW);
    expect(
      await (await object.fetch(await presenceRequest(makeIdentity(54).peerId))).json(),
    ).toEqual({ present: false });
  });

  it('answers false for a room without connections', async () => {
    const object = new RoomDurableObject(new MemoryContext(), env, () => NOW);
    expect(
      await (await object.fetch(await presenceRequest(makeIdentity(55).peerId))).json(),
    ).toEqual({ present: false });
  });

  it('reads without SQL statements, alarm changes, accepted sockets or sent messages', async () => {
    const context = new MemoryContext();
    const { object, host } = await roomWithHost(context);
    const statements = context.sqlStatements.length;
    const alarm = context.alarmTime;
    const sockets = context.sockets.length;
    const sent = context.sockets.map((socket) => socket.sent.length);

    await object.fetch(await presenceRequest(host));

    expect(context.sqlStatements.length).toBe(statements);
    expect(context.alarmTime).toBe(alarm);
    expect(context.sockets.length).toBe(sockets);
    expect(context.sockets.map((socket) => socket.sent.length)).toEqual(sent);
  });

  it('runs no SQL statement and schedules no alarm for a query on a never-created room', async () => {
    const context = new MemoryContext();
    const object = new RoomDurableObject(context, env, () => NOW);

    const response = await object.fetch(await presenceRequest(makeIdentity(58).peerId));

    expect(await response.json()).toEqual({ present: false });
    expect(context.sqlStatements).toEqual([]);
    expect(context.alarmTime).toBeNull();
  });

  it('accepts connections after a query with the same messages, SQL and alarm as without one', async () => {
    const queried = new MemoryContext();
    const queriedObject = new RoomDurableObject(queried, env, () => NOW);
    await queriedObject.fetch(await presenceRequest(makeIdentity(51).peerId));
    const queriedRoom = await roomWithHost(queried, queriedObject);
    const plain = new MemoryContext();
    const plainRoom = await roomWithHost(plain);

    expect(queriedRoom.host).toBe(plainRoom.host);
    expect(queried.sockets.map((socket) => socket.sent)).toEqual(
      plain.sockets.map((socket) => socket.sent),
    );
    expect(queried.sqlStatements).toEqual(plain.sqlStatements);
    expect(queried.alarmTime).toBe(plain.alarmTime);
    expect(
      await (await queriedObject.fetch(await presenceRequest(queriedRoom.host))).json(),
    ).toEqual({ present: true });
  });

  it('creates the tables and deletes expired nonces when it accepts the first connection', () => {
    const context = new MemoryContext();
    const object = new RoomDurableObject(context, env, () => NOW);

    object.acceptSocket(new MemorySocket(), SCOPE, 'c-first', NOW);

    expect(context.sqlStatements[0]).toMatch(/^CREATE TABLE IF NOT EXISTS room_peer/);
    expect(context.sqlStatements).toContain('DELETE FROM register_nonce WHERE expires_at < ?');
    expect(context.alarmTime).toBeGreaterThan(NOW);
  });

  it('creates the tables once per instance across later connections and messages', async () => {
    const context = new MemoryContext();
    await roomWithHost(context);

    expect(
      context.sqlStatements.filter((statement) =>
        statement.startsWith('CREATE TABLE IF NOT EXISTS room_peer'),
      ),
    ).toHaveLength(1);
  });

  it('creates the tables and deletes expired nonces when an alarm reaches an instance without connections', async () => {
    const context = new MemoryContext();
    await roomWithHost(context);
    const countNonces = (): unknown =>
      context.storage.sql.exec('SELECT COUNT(*) AS n FROM register_nonce').toArray();
    expect(countNonces()).toEqual([{ n: 2 }]);
    context.sockets.length = 0;
    const later = NOW + 24 * 60 * 60 * 1000;
    const woken = new RoomDurableObject(context, env, () => later);
    const before = context.sqlStatements.length;

    woken.alarm();

    const statements = context.sqlStatements.slice(before);
    expect(statements[0]).toMatch(/^CREATE TABLE IF NOT EXISTS room_peer/);
    expect(statements).toContain('DELETE FROM register_nonce WHERE expires_at < ?');
    expect(countNonces()).toEqual([{ n: 0 }]);
  });

  it('rejects a request without a valid internal token', async () => {
    const { object, host } = await roomWithHost(new MemoryContext());
    const response = await object.fetch(await presenceRequest(host, { token: 'v1.1.invalid' }));
    expect(response.status).toBe(403);
  });

  it('rejects a token issued for another room scope', async () => {
    const { object, host } = await roomWithHost(new MemoryContext());
    const otherScope = 'room:123e4567-e89b-42d3-b456-426614174001';
    const request = await presenceRequest(host);
    request.headers.set(
      INTERNAL_AUTH_HEADER,
      await createInternalAuthToken({
        secret: INTERNAL_SECRET,
        purpose: 'presence',
        bucket: otherScope,
        now: NOW,
      }),
    );
    expect((await object.fetch(request)).status).toBe(403);
  });

  it('rejects a scope that differs from the room it serves', async () => {
    const { object, host } = await roomWithHost(new MemoryContext());
    const response = await object.fetch(
      await presenceRequest(host, { scope: 'room:123e4567-e89b-42d3-b456-426614174001' }),
    );
    expect(response.status).toBe(409);
  });

  it.each([
    ['not JSON', '{'],
    ['null', 'null'],
    ['an empty PeerId', JSON.stringify({ peerId: '' })],
    ['a non-string PeerId', JSON.stringify({ peerId: 7 })],
    ['an extra field', JSON.stringify({ peerId: 'z-peer', extra: 1 })],
  ])('rejects a body with %s', async (_name, body) => {
    const { object } = await roomWithHost(new MemoryContext());
    const request = new Request(`https://internal/presence?room=${encodeURIComponent(SCOPE)}`, {
      method: 'POST',
      headers: {
        [INTERNAL_AUTH_HEADER]: await createInternalAuthToken({
          secret: INTERNAL_SECRET,
          purpose: 'presence',
          bucket: SCOPE,
          now: NOW,
        }),
      },
      body,
    });
    expect((await object.fetch(request)).status).toBe(400);
  });

  it('rejects a non-canonical scope even with a token issued for it', async () => {
    const object = new RoomDurableObject(new MemoryContext(), env, () => NOW);
    const response = await object.fetch(
      await presenceRequest(makeIdentity(57).peerId, { scope: 'lobby' }),
    );
    expect(response.status).toBe(400);
  });

  it('is unavailable when the internal secret is not configured', async () => {
    const object = new RoomDurableObject(new MemoryContext(), {}, () => NOW);
    const response = await object.fetch(await presenceRequest(makeIdentity(56).peerId));
    expect(response.status).toBe(503);
  });
});
