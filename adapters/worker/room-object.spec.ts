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
  TIMESTAMP_TOLERANCE_MS,
} from '../../core/constants';
import { makeIdentity, makeRegisterRaw, makeSignedSignalRaw } from '../../core/test-support';
import type { HibernatableWebSocket, RoomDurableObjectContext, SqlCursor, SqlValue } from './env';
import { createInternalAuthToken, INTERNAL_AUTH_HEADER } from './rate-limit';
import { RoomDurableObject } from './room-object';
import { parseSocketAttachment } from './socket-state';

const NOW = 1_700_000_000_000;
const SCOPE = 'room:123e4567-e89b-42d3-a456-426614174000';
const OTHER_SCOPE = 'room:123e4567-e89b-42d3-b456-426614174001';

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
  setAlarmCalls = 0;
  deleteAllCalls = 0;
  readonly clearCalls: string[] = [];
  private readonly db = new DatabaseSync(':memory:');

  tableNames(): string[] {
    return (
      this.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as { name: string }[]
    ).map((row) => row.name);
  }

  peerRows(): { conn_id: string; peer_id: string; registration_order: number }[] {
    return this.db
      .prepare(
        'SELECT conn_id, peer_id, registration_order FROM room_peer ORDER BY registration_order',
      )
      .all() as { conn_id: string; peer_id: string; registration_order: number }[];
  }

  rowCount(table: string): number {
    return (this.db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number }).n;
  }

  roomPeerWrites(): string[] {
    return this.sqlStatements.filter((statement) =>
      /^(INSERT INTO|DELETE FROM|UPDATE) room_peer\b/.test(statement),
    );
  }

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
      this.setAlarmCalls += 1;
      this.alarmTime = scheduledTime;
      return Promise.resolve();
    },
    deleteAlarm: (): Promise<void> => {
      this.clearCalls.push('deleteAlarm');
      this.alarmTime = null;
      return Promise.resolve();
    },
    deleteAll: (): Promise<void> => {
      this.clearCalls.push('deleteAll');
      this.deleteAllCalls += 1;
      for (const name of this.tableNames()) this.db.exec(`DROP TABLE "${name}"`);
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

function lastRoomPeers(socket: MemorySocket): unknown {
  return (messagesOfType(socket, 'room-state').at(-1)?.['payload'] as { peers: unknown }).peers;
}

let nextNonceByte = 100;

function offerRaw(
  identity: ReturnType<typeof makeIdentity>,
  target: ReturnType<typeof makeIdentity>,
  now: number,
): Promise<string> {
  nextNonceByte = (nextNonceByte + 1) % 256;
  return makeSignedSignalRaw({
    identity,
    scope: SCOPE,
    target: target.peerId,
    message: { type: 'sdp-offer', sdp: `offer ${now}` },
    now,
    nonceByte: nextNonceByte,
  });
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

  it('keeps seen signal nonces in instance memory: the same instance drops a resent signal, a new instance starts with an empty table and relays it, and registration order is restored', async () => {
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
    first.webSocketMessage(aliceSocket, offer);
    expect(messagesOfType(bobSocket, 'signal-v1')).toHaveLength(1);

    const woken = new RoomDurableObject(context, {}, () => NOW + TIMESTAMP_TOLERANCE_MS);
    woken.webSocketMessage(aliceSocket, offer);
    expect(messagesOfType(bobSocket, 'signal-v1')).toHaveLength(2);
    expect(messagesOfType(aliceSocket, 'error')).toEqual([]);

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
    expect(context.roomPeerWrites()).toEqual([]);
  });

  it('runs no SQL statement, keeps the attachment without the nonce and creates no signal nonce table when it relays a signal', async () => {
    const context = new MemoryContext();
    const alice = makeIdentity(76);
    const bob = makeIdentity(77);
    const aliceSocket = new MemorySocket();
    const bobSocket = new MemorySocket();
    const object = new RoomDurableObject(context, {}, () => NOW);
    object.acceptSocket(aliceSocket, SCOPE, 'c-memory-alice', NOW);
    object.webSocketMessage(aliceSocket, await makeRegisterRaw(alice, SCOPE, NOW));
    object.acceptSocket(bobSocket, SCOPE, 'c-memory-bob', NOW);
    object.webSocketMessage(bobSocket, await makeRegisterRaw(bob, SCOPE, NOW));
    context.sqlStatements.length = 0;

    const offer = await offerRaw(alice, bob, NOW);
    object.webSocketMessage(aliceSocket, offer);

    expect(messagesOfType(bobSocket, 'signal-v1')).toHaveLength(1);
    expect(context.sqlStatements).toEqual([]);
    expect(context.tableNames()).toEqual(['register_nonce', 'room_peer']);
    const { nonceHex } = JSON.parse(offer) as { nonceHex: string };
    expect(JSON.stringify(aliceSocket.deserializeAttachment())).not.toContain(nonceHex);
  });

  it('inserts one room_peer row when a peer registers and deletes one row when its connection closes', async () => {
    const context = new MemoryContext();
    const object = new RoomDurableObject(context, {}, () => NOW);
    const sockets = [new MemorySocket(), new MemorySocket(), new MemorySocket()];
    for (const [index, socket] of sockets.entries()) {
      object.acceptSocket(socket, SCOPE, `c-row-${index}`, NOW);
      object.webSocketMessage(socket, await makeRegisterRaw(makeIdentity(60 + index), SCOPE, NOW));
    }
    expect(context.roomPeerWrites().map((statement) => statement.split(' (')[0])).toEqual([
      'INSERT INTO room_peer',
      'INSERT INTO room_peer',
      'INSERT INTO room_peer',
    ]);
    context.sqlStatements.length = 0;

    object.webSocketClose(sockets[1]!);

    expect(context.roomPeerWrites()).toEqual(['DELETE FROM room_peer WHERE conn_id = ?']);
    expect(context.peerRows().map((row) => row.conn_id)).toEqual(['c-row-0', 'c-row-2']);
  });

  it('gives a peer that joins after a middle member left the order after the current maximum, and restores that order after wake', async () => {
    const context = new MemoryContext();
    const [alice, bob, charlie, dave, erin] = [90, 91, 92, 93, 94].map((seed) =>
      makeIdentity(seed),
    );
    const object = new RoomDurableObject(context, {}, () => NOW);
    const join = async (
      room: RoomDurableObject,
      identity: ReturnType<typeof makeIdentity>,
      connId: string,
    ): Promise<MemorySocket> => {
      const socket = new MemorySocket();
      room.acceptSocket(socket, SCOPE, connId, NOW);
      room.webSocketMessage(socket, await makeRegisterRaw(identity, SCOPE, NOW));
      return socket;
    };
    await join(object, alice!, 'c-a');
    const bobSocket = await join(object, bob!, 'c-b');
    await join(object, charlie!, 'c-c');
    object.webSocketClose(bobSocket);
    context.sockets.splice(context.sockets.indexOf(bobSocket), 1);
    const daveSocket = await join(object, dave!, 'c-d');

    expect(lastRoomPeers(daveSocket)).toEqual([alice!.peerId, charlie!.peerId, dave!.peerId]);
    expect(context.peerRows().map((row) => [row.conn_id, row.registration_order])).toEqual([
      ['c-a', 0],
      ['c-c', 2],
      ['c-d', 3],
    ]);

    const woken = new RoomDurableObject(context, {}, () => NOW);
    const erinSocket = await join(woken, erin!, 'c-e');

    expect(lastRoomPeers(erinSocket)).toEqual([
      alice!.peerId,
      charlie!.peerId,
      dave!.peerId,
      erin!.peerId,
    ]);
    expect(context.peerRows().at(-1)).toEqual({
      conn_id: 'c-e',
      peer_id: erin!.peerId,
      registration_order: 4,
    });
  });

  it('keeps the registration position when a PeerId registers again on a new connection, with one room_peer update', async () => {
    const context = new MemoryContext();
    const alice = makeIdentity(95);
    const bob = makeIdentity(96);
    const charlie = makeIdentity(97);
    const object = new RoomDurableObject(context, {}, () => NOW);
    const aliceSocket = new MemorySocket();
    object.acceptSocket(aliceSocket, SCOPE, 'c-alice-1', NOW);
    object.webSocketMessage(aliceSocket, await makeRegisterRaw(alice, SCOPE, NOW));
    const bobSocket = new MemorySocket();
    object.acceptSocket(bobSocket, SCOPE, 'c-bob', NOW);
    object.webSocketMessage(bobSocket, await makeRegisterRaw(bob, SCOPE, NOW));
    context.sqlStatements.length = 0;

    const aliceAgain = new MemorySocket();
    object.acceptSocket(aliceAgain, SCOPE, 'c-alice-2', NOW);
    object.webSocketMessage(aliceAgain, await makeRegisterRaw(alice, SCOPE, NOW + 1));

    expect(context.roomPeerWrites()).toEqual([
      'UPDATE room_peer SET conn_id = ? WHERE conn_id = ?',
    ]);
    expect(context.peerRows().map((row) => [row.conn_id, row.registration_order])).toEqual([
      ['c-alice-2', 0],
      ['c-bob', 1],
    ]);

    context.sockets.splice(context.sockets.indexOf(aliceSocket), 1);
    const woken = new RoomDurableObject(context, {}, () => NOW);
    const charlieSocket = new MemorySocket();
    woken.acceptSocket(charlieSocket, SCOPE, 'c-charlie', NOW);
    woken.webSocketMessage(charlieSocket, await makeRegisterRaw(charlie, SCOPE, NOW));

    expect(lastRoomPeers(charlieSocket)).toEqual([alice.peerId, bob.peerId, charlie.peerId]);
  });

  it('registers the same PeerId again on a new connection after a restart without sockets, with one room_peer row', async () => {
    const context = new MemoryContext();
    const alice = makeIdentity(106);
    const first = new RoomDurableObject(context, {}, () => NOW);
    first.acceptSocket(new MemorySocket(), SCOPE, 'c-before-restart', NOW);
    first.webSocketMessage(context.sockets[0]!, await makeRegisterRaw(alice, SCOPE, NOW));
    context.sockets.length = 0;

    const restarted = new RoomDurableObject(context, {}, () => NOW + 1_000);
    const socket = new MemorySocket();
    restarted.acceptSocket(socket, SCOPE, 'c-after-restart', NOW + 1_000);
    restarted.webSocketMessage(socket, await makeRegisterRaw(alice, SCOPE, NOW + 1_000));

    expect(socket.closed).toEqual([]);
    expect(lastRoomPeers(socket)).toEqual([alice.peerId]);
    expect(context.peerRows()).toEqual([
      { conn_id: 'c-after-restart', peer_id: alice.peerId, registration_order: 0 },
    ]);
  });

  it('registers the same PeerId again after an alarm reaches a restarted instance without sockets', async () => {
    const context = new MemoryContext();
    const alice = makeIdentity(107);
    const first = new RoomDurableObject(context, {}, () => NOW);
    first.acceptSocket(new MemorySocket(), SCOPE, 'c-before-alarm', NOW);
    first.webSocketMessage(context.sockets[0]!, await makeRegisterRaw(alice, SCOPE, NOW));
    context.sockets.length = 0;

    const restarted = new RoomDurableObject(context, {}, () => NOW + 1_000);
    await restarted.alarm();
    const socket = new MemorySocket();
    restarted.acceptSocket(socket, SCOPE, 'c-after-alarm', NOW + 1_000);
    restarted.webSocketMessage(socket, await makeRegisterRaw(alice, SCOPE, NOW + 1_000));

    expect(context.deleteAllCalls).toBe(0);
    expect(lastRoomPeers(socket)).toEqual([alice.peerId]);
    expect(context.peerRows().map((row) => row.conn_id)).toEqual(['c-after-alarm']);
  });

  it('registers again a PeerId whose room_peer row has no socket when the instance wakes with other sockets', async () => {
    const context = new MemoryContext();
    const alice = makeIdentity(108);
    const bob = makeIdentity(109);
    const first = new RoomDurableObject(context, {}, () => NOW);
    const aliceSocket = new MemorySocket();
    first.acceptSocket(aliceSocket, SCOPE, 'c-wake-stay', NOW);
    first.webSocketMessage(aliceSocket, await makeRegisterRaw(alice, SCOPE, NOW));
    const bobSocket = new MemorySocket();
    first.acceptSocket(bobSocket, SCOPE, 'c-wake-gone', NOW);
    first.webSocketMessage(bobSocket, await makeRegisterRaw(bob, SCOPE, NOW));
    context.sockets.splice(context.sockets.indexOf(bobSocket), 1);

    const woken = new RoomDurableObject(context, {}, () => NOW + 1_000);
    const bobAgain = new MemorySocket();
    woken.acceptSocket(bobAgain, SCOPE, 'c-wake-back', NOW + 1_000);
    woken.webSocketMessage(bobAgain, await makeRegisterRaw(bob, SCOPE, NOW + 1_000));

    expect(bobAgain.closed).toEqual([]);
    expect(lastRoomPeers(bobAgain)).toEqual([alice.peerId, bob.peerId]);
    expect(context.peerRows().map((row) => row.conn_id)).toEqual(['c-wake-stay', 'c-wake-back']);
  });
});

describe('RoomDurableObject alarm scheduling', () => {
  /**
   * 模擬執行期：把時鐘撥到每個不晚於 until 的已排定 alarm 時間並執行 alarm，記錄執行時間。
   * 執行期在 alarm 執行時消耗該 alarm，所以執行前先清掉測試替身的 alarm 時間。
   */
  async function runAlarmsUntil(
    context: MemoryContext,
    object: RoomDurableObject,
    clock: { now: number },
    until: number,
    fired: number[],
  ): Promise<void> {
    while (context.alarmTime !== null && context.alarmTime <= until) {
      clock.now = Math.max(clock.now, context.alarmTime);
      fired.push(clock.now);
      context.alarmTime = null;
      await object.alarm();
    }
    clock.now = until;
  }

  it('schedules the first alarm at the registration deadline of a new connection', () => {
    const context = new MemoryContext();
    const object = new RoomDurableObject(context, {}, () => NOW);

    object.acceptSocket(new MemorySocket(), SCOPE, 'c-first-alarm', NOW);

    expect(context.alarmTime).toBe(NOW + REGISTER_DEADLINE_MS + 1);
  });

  it('keeps the earlier registration-deadline alarm after the connection registers and schedules the register nonce expiry when that alarm fires', async () => {
    const context = new MemoryContext();
    const object = new RoomDurableObject(context, {}, () => NOW);
    const socket = new MemorySocket();
    object.acceptSocket(socket, SCOPE, 'c-registered', NOW);
    object.webSocketMessage(socket, await makeRegisterRaw(makeIdentity(98), SCOPE, NOW));

    expect(context.alarmTime).toBe(NOW + REGISTER_DEADLINE_MS + 1);

    await object.alarm();

    expect(context.alarmTime).toBe(NOW + TIMESTAMP_TOLERANCE_MS + 1);
  });

  it('calls setAlarm no more while relaying signals that need no earlier alarm', async () => {
    let clock = NOW;
    const context = new MemoryContext();
    const alice = makeIdentity(99);
    const bob = makeIdentity(100);
    const aliceSocket = new MemorySocket();
    const bobSocket = new MemorySocket();
    const object = new RoomDurableObject(context, {}, () => clock);
    object.acceptSocket(aliceSocket, SCOPE, 'c-quiet-alice', clock);
    object.webSocketMessage(aliceSocket, await makeRegisterRaw(alice, SCOPE, clock));
    object.acceptSocket(bobSocket, SCOPE, 'c-quiet-bob', clock);
    object.webSocketMessage(bobSocket, await makeRegisterRaw(bob, SCOPE, clock));
    const calls = context.setAlarmCalls;
    const alarm = context.alarmTime;

    for (let index = 0; index < 8; index += 1) {
      clock += 500;
      object.webSocketMessage(aliceSocket, await offerRaw(alice, bob, clock));
    }

    expect(messagesOfType(bobSocket, 'signal-v1')).toHaveLength(8);
    expect(context.setAlarmCalls).toBe(calls);
    expect(context.alarmTime).toBe(alarm);
  });

  it('calls setAlarm once when a woken instance restores a room and not again for later signals', async () => {
    const context = new MemoryContext();
    const alice = makeIdentity(101);
    const bob = makeIdentity(102);
    const aliceSocket = new MemorySocket();
    const bobSocket = new MemorySocket();
    const first = new RoomDurableObject(context, {}, () => NOW);
    first.acceptSocket(aliceSocket, SCOPE, 'c-wake-alice', NOW);
    first.webSocketMessage(aliceSocket, await makeRegisterRaw(alice, SCOPE, NOW));
    first.acceptSocket(bobSocket, SCOPE, 'c-wake-bob', NOW);
    first.webSocketMessage(bobSocket, await makeRegisterRaw(bob, SCOPE, NOW));
    const calls = context.setAlarmCalls;

    const woken = new RoomDurableObject(context, {}, () => NOW + 1_000);
    expect(context.setAlarmCalls).toBe(calls + 1);
    expect(context.alarmTime).toBe(NOW + TIMESTAMP_TOLERANCE_MS + 1);

    woken.webSocketMessage(aliceSocket, await offerRaw(alice, bob, NOW + 1_000));
    woken.webSocketMessage(bobSocket, await offerRaw(bob, alice, NOW + 1_000));

    expect(messagesOfType(bobSocket, 'signal-v1')).toHaveLength(1);
    expect(context.setAlarmCalls).toBe(calls + 1);
  });

  it('fires the alarm at its scheduled time while messages arrive every 2 seconds, reclaiming a pending connection and deleting expired register nonce rows', async () => {
    const clock = { now: NOW };
    const context = new MemoryContext();
    const alice = makeIdentity(103);
    const bob = makeIdentity(104);
    const aliceSocket = new MemorySocket();
    const bobSocket = new MemorySocket();
    const pendingSocket = new MemorySocket();
    const object = new RoomDurableObject(context, {}, () => clock.now);
    object.acceptSocket(aliceSocket, SCOPE, 'c-busy-alice', NOW);
    object.webSocketMessage(aliceSocket, await makeRegisterRaw(alice, SCOPE, NOW));
    object.acceptSocket(bobSocket, SCOPE, 'c-busy-bob', NOW);
    object.webSocketMessage(bobSocket, await makeRegisterRaw(bob, SCOPE, NOW));
    object.acceptSocket(pendingSocket, SCOPE, 'c-busy-pending', NOW);
    const fired: number[] = [];

    for (let at = NOW + 2_000; at <= NOW + TIMESTAMP_TOLERANCE_MS + 4_000; at += 2_000) {
      await runAlarmsUntil(context, object, clock, at, fired);
      object.webSocketMessage(aliceSocket, await offerRaw(alice, bob, at));
    }

    expect(messagesOfType(bobSocket, 'signal-v1')).toHaveLength(17);
    expect(fired).toEqual([NOW + REGISTER_DEADLINE_MS + 1, NOW + TIMESTAMP_TOLERANCE_MS + 1]);
    expect(pendingSocket.closed).toEqual([{ code: 1008, reason: ERR_REGISTER_TIMEOUT }]);
    expect(context.rowCount('register_nonce')).toBe(0);
    expect(aliceSocket.closed).toEqual([]);
    expect(bobSocket.closed).toEqual([]);
  });

  it('schedules the next alarm at the peer liveness deadline when only registered peers with expired register nonces remain', async () => {
    let clock = NOW;
    const context = new MemoryContext();
    const object = new RoomDurableObject(context, {}, () => clock);
    const socket = new MemorySocket();
    object.acceptSocket(socket, SCOPE, 'c-liveness', clock);
    object.webSocketMessage(socket, await makeRegisterRaw(makeIdentity(105), SCOPE, clock));

    clock += TIMESTAMP_TOLERANCE_MS + 1;
    await object.alarm();

    expect(context.alarmTime).toBe(clock + PEER_TIMEOUT_MS + 1);
  });

  it('schedules the cleanup alarm at the current time when the last member leaves with a leave message after every nonce expired', async () => {
    let clock = NOW;
    const context = new MemoryContext();
    const object = new RoomDurableObject(context, {}, () => clock);
    const alice = makeIdentity(110);
    const socket = new MemorySocket();
    object.acceptSocket(socket, SCOPE, 'c-leave-last', clock);
    object.webSocketMessage(socket, await makeRegisterRaw(alice, SCOPE, clock));
    clock = NOW + TIMESTAMP_TOLERANCE_MS + 1;
    await object.alarm();
    expect(context.alarmTime).toBe(clock + PEER_TIMEOUT_MS + 1);

    clock = NOW + TIMESTAMP_TOLERANCE_MS + 10;
    object.webSocketMessage(
      socket,
      JSON.stringify({ type: 'leave', sender: alice.peerId, payload: {} }),
    );

    expect(socket.closed).toEqual([{ code: 1008, reason: 'left' }]);
    expect(context.peerRows()).toEqual([]);
    expect(context.alarmTime).toBe(clock);
  });
});

describe('RoomDurableObject storage cleanup', () => {
  async function closedRoom(clock: { now: number }): Promise<{
    context: MemoryContext;
    object: RoomDurableObject;
  }> {
    const context = new MemoryContext();
    const object = new RoomDurableObject(context, {}, () => clock.now);
    const sockets = [new MemorySocket(), new MemorySocket()];
    for (const [index, socket] of sockets.entries()) {
      object.acceptSocket(socket, SCOPE, `c-cleanup-${index}`, clock.now);
      object.webSocketMessage(
        socket,
        await makeRegisterRaw(makeIdentity(80 + index), SCOPE, clock.now),
      );
    }
    for (const socket of sockets) object.webSocketClose(socket);
    context.sockets.length = 0;
    return { context, object };
  }

  it('keeps an earlier alarm when the last connection closes, and that alarm reschedules the cleanup 1 ms after the latest nonce expiry', async () => {
    const clock = { now: NOW };
    const context = new MemoryContext();
    const object = new RoomDurableObject(context, {}, () => clock.now);
    const first = new MemorySocket();
    const second = new MemorySocket();
    object.acceptSocket(first, SCOPE, 'c-first', NOW);
    object.webSocketMessage(first, await makeRegisterRaw(makeIdentity(82), SCOPE, NOW));
    object.acceptSocket(second, SCOPE, 'c-second', NOW);
    object.webSocketMessage(second, await makeRegisterRaw(makeIdentity(83), SCOPE, NOW + 5));
    const earlierAlarm = context.alarmTime;

    clock.now = NOW + 10;
    object.webSocketClose(first);
    object.webSocketClose(second);
    context.sockets.length = 0;
    expect(context.alarmTime).toBe(earlierAlarm);

    await object.alarm();
    expect(context.deleteAllCalls).toBe(0);
    expect(context.alarmTime).toBe(NOW + 5 + TIMESTAMP_TOLERANCE_MS + 1);
  });

  it('schedules the cleanup alarm at the current time when every nonce has expired before the last connection closes', async () => {
    let clock = NOW;
    const context = new MemoryContext();
    const object = new RoomDurableObject(context, {}, () => clock);
    const socket = new MemorySocket();
    object.acceptSocket(socket, SCOPE, 'c-late-close', clock);
    object.webSocketMessage(socket, await makeRegisterRaw(makeIdentity(86), SCOPE, clock));
    clock = NOW + TIMESTAMP_TOLERANCE_MS + 1;
    await object.alarm();

    clock = NOW + TIMESTAMP_TOLERANCE_MS + 10;
    object.webSocketClose(socket);

    expect(context.alarmTime).toBe(clock);
  });

  it('keeps the tables and reschedules the cleanup while a nonce is unexpired', async () => {
    const clock = { now: NOW };
    const { context, object } = await closedRoom(clock);

    clock.now = NOW + 1;
    await object.alarm();

    expect(context.deleteAllCalls).toBe(0);
    expect(context.tableNames()).toContain('register_nonce');
    expect(context.alarmTime).toBe(NOW + TIMESTAMP_TOLERANCE_MS + 1);
  });

  it('clears the object storage and its alarm once every nonce has expired', async () => {
    const clock = { now: NOW };
    const { context, object } = await closedRoom(clock);

    clock.now = NOW + TIMESTAMP_TOLERANCE_MS + 1;
    await object.alarm();

    expect(context.deleteAllCalls).toBe(1);
    expect(context.tableNames()).toEqual([]);
    expect(context.alarmTime).toBeNull();
  });

  it('creates the tables again and registers a connection after the storage is cleared', async () => {
    const clock = { now: NOW };
    const { context, object } = await closedRoom(clock);
    clock.now = NOW + TIMESTAMP_TOLERANCE_MS + 1;
    await object.alarm();

    const socket = new MemorySocket();
    const identity = makeIdentity(84);
    object.acceptSocket(socket, SCOPE, 'c-after-clear', clock.now);
    object.webSocketMessage(socket, await makeRegisterRaw(identity, SCOPE, clock.now));

    expect(context.tableNames()).toContain('room_peer');
    expect(messagesOfType(socket, 'room-state').at(-1)?.['payload']).toEqual({
      peers: [identity.peerId],
    });
  });

  it('schedules the cleanup alarm when a tick closes the last connection', async () => {
    let clock = NOW;
    const context = new MemoryContext();
    const object = new RoomDurableObject(context, {}, () => clock);
    const socket = new MemorySocket();
    object.acceptSocket(socket, SCOPE, 'c-deadline', clock);

    clock += REGISTER_DEADLINE_MS + 1;
    await object.alarm();

    expect(socket.closed).toEqual([{ code: 1008, reason: ERR_REGISTER_TIMEOUT }]);
    expect(context.alarmTime).toBe(clock);
  });

  it('keeps the storage and schedules the peer liveness deadline when the alarm finds a registered peer', async () => {
    let clock = NOW;
    const context = new MemoryContext();
    const object = new RoomDurableObject(context, {}, () => clock);
    const socket = new MemorySocket();
    object.acceptSocket(socket, SCOPE, 'c-stay', clock);
    object.webSocketMessage(socket, await makeRegisterRaw(makeIdentity(85), SCOPE, clock));

    clock += TIMESTAMP_TOLERANCE_MS + 1;
    await object.alarm();

    expect(context.deleteAllCalls).toBe(0);
    expect(context.tableNames()).toContain('room_peer');
    expect(context.alarmTime).toBe(clock + PEER_TIMEOUT_MS + 1);
  });

  it('issues deleteAlarm and then deleteAll before awaiting either when it clears the storage', async () => {
    const clock = { now: NOW };
    const { context, object } = await closedRoom(clock);
    clock.now = NOW + TIMESTAMP_TOLERANCE_MS + 1;

    const pending = object.alarm();
    expect(context.clearCalls).toEqual(['deleteAlarm', 'deleteAll']);
    await pending;
    expect(context.clearCalls).toEqual(['deleteAlarm', 'deleteAll']);
  });

  it('resets the room scope after the storage is cleared', async () => {
    const clock = { now: NOW };
    const { context, object } = await closedRoom(clock);
    clock.now = NOW + TIMESTAMP_TOLERANCE_MS + 1;
    await object.alarm();

    const socket = new MemorySocket();
    object.acceptSocket(socket, OTHER_SCOPE, 'c-other-scope', clock.now);

    expect(socket.closed).toEqual([]);
    expect(context.sockets).toEqual([socket]);
  });

  it('clears the storage once every register nonce expired, with a relayed signal still inside the timestamp window', async () => {
    let clock = NOW;
    const context = new MemoryContext();
    const object = new RoomDurableObject(context, {}, () => clock);
    const alice = makeIdentity(87);
    const bob = makeIdentity(88);
    const aliceSocket = new MemorySocket();
    const bobSocket = new MemorySocket();
    object.acceptSocket(aliceSocket, SCOPE, 'c-signal-alice', clock);
    object.webSocketMessage(aliceSocket, await makeRegisterRaw(alice, SCOPE, clock));
    object.acceptSocket(bobSocket, SCOPE, 'c-signal-bob', clock);
    object.webSocketMessage(bobSocket, await makeRegisterRaw(bob, SCOPE, clock));
    const signalAt = NOW + 20_000;
    clock = signalAt;
    object.webSocketMessage(
      aliceSocket,
      await makeSignedSignalRaw({
        identity: alice,
        scope: SCOPE,
        target: bob.peerId,
        message: { type: 'sdp-offer', sdp: 'offer' },
        now: signalAt,
        nonceByte: 11,
      }),
    );
    expect(messagesOfType(bobSocket, 'signal-v1')).toHaveLength(1);
    object.webSocketClose(aliceSocket);
    object.webSocketClose(bobSocket);
    context.sockets.length = 0;

    clock = NOW + TIMESTAMP_TOLERANCE_MS + 1;
    await object.alarm();

    expect(context.deleteAllCalls).toBe(1);
    expect(context.tableNames()).toEqual([]);
    expect(context.alarmTime).toBeNull();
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

  it('creates the tables, deletes expired nonces and clears the storage when an alarm reaches an instance without connections', async () => {
    const context = new MemoryContext();
    await roomWithHost(context);
    expect(context.storage.sql.exec('SELECT COUNT(*) AS n FROM register_nonce').toArray()).toEqual([
      { n: 2 },
    ]);
    context.sockets.length = 0;
    const later = NOW + 24 * 60 * 60 * 1000;
    const woken = new RoomDurableObject(context, env, () => later);
    const before = context.sqlStatements.length;

    await woken.alarm();

    const statements = context.sqlStatements.slice(before);
    expect(statements[0]).toMatch(/^CREATE TABLE IF NOT EXISTS room_peer/);
    expect(statements).toContain('DELETE FROM register_nonce WHERE expires_at < ?');
    expect(context.deleteAllCalls).toBe(1);
    expect(context.tableNames()).toEqual([]);
    expect(context.alarmTime).toBeNull();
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
