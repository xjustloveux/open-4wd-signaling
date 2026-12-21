import { describe, expect, it } from 'vitest';
import { emptyRoom, nonceKey } from './state';
import { SIGNAL_NONCE_MAX_ENTRIES, step } from './room';
import {
  makeIdentity,
  makeRawSignalRaw,
  makeRegisterRaw,
  makeRoomRecord,
  makeSignedSignalRaw,
} from './test-support';
import { ROOM_RECORD_MAX_BYTES } from './protocol';
import {
  ERR_LEFT,
  ERR_RELAY_FULL,
  ERR_TARGET_NOT_FOUND,
  TIMESTAMP_TOLERANCE_MS,
} from './constants';

const NOW = 1_700_000_000_000;
const ROOM = 'room:123e4567-e89b-42d3-a456-426614174000';

async function twoPeerRoom() {
  const alice = makeIdentity(1);
  const bob = makeIdentity(2);
  let state = emptyRoom(ROOM);
  state = step(state, { kind: 'connected', conn: 'a' }, NOW).state;
  state = step(
    state,
    { kind: 'message', conn: 'a', raw: await makeRegisterRaw(alice, ROOM, NOW) },
    NOW,
  ).state;
  state = step(state, { kind: 'connected', conn: 'b' }, NOW).state;
  state = step(
    state,
    { kind: 'message', conn: 'b', raw: await makeRegisterRaw(bob, ROOM, NOW) },
    NOW,
  ).state;
  return { alice, bob, state };
}

async function roomOf(members: readonly (readonly [string, ReturnType<typeof makeIdentity>])[]) {
  let state = emptyRoom(ROOM);
  for (const [conn, identity] of members) {
    state = step(state, { kind: 'connected', conn }, NOW).state;
    state = step(
      state,
      { kind: 'message', conn, raw: await makeRegisterRaw(identity, ROOM, NOW) },
      NOW,
    ).state;
  }
  return state;
}

function nonceHexOf(raw: string): string {
  return (JSON.parse(raw) as { nonceHex: string }).nonceHex;
}

describe('step —— 轉發', () => {
  it('sdp-offer 轉發給 target 所在連線', async () => {
    const { alice, bob, state } = await twoPeerRoom();
    const raw = await makeSignedSignalRaw({
      identity: alice,
      scope: ROOM,
      target: bob.peerId,
      message: { type: 'sdp-offer', sdp: 'v=0' },
      now: NOW,
    });
    const result = step(state, { kind: 'message', conn: 'a', raw }, NOW);
    expect(result.effects).toHaveLength(1);
    expect(result.effects[0]).toMatchObject({ kind: 'send', conn: 'b' });
    // 轉發不改寫、不上鎖：送出的 wire 須與收到的原始 JSON 逐位元相同
    expect((result.effects[0] as { wire: unknown }).wire).toEqual(JSON.parse(raw));
  });

  it('target 不存在回 target-not-found 給發送者', async () => {
    const { alice, state } = await twoPeerRoom();
    const nobody = makeIdentity(3);
    const raw = await makeSignedSignalRaw({
      identity: alice,
      scope: ROOM,
      target: nobody.peerId,
      message: { type: 'ice-candidate', candidate: { candidate: 'x' } },
      now: NOW,
    });
    const result = step(state, { kind: 'message', conn: 'a', raw }, NOW);
    expect(result.effects).toEqual([
      {
        kind: 'send',
        conn: 'a',
        wire: {
          type: 'error',
          sender: 'server',
          payload: { code: ERR_TARGET_NOT_FOUND, nonceHex: nonceHexOf(raw) },
        },
      },
    ]);
  });

  it('多位成員同時離房時，每則退回都帶被退回那則訊息的 nonceHex', async () => {
    const alice = makeIdentity(1);
    const bob = makeIdentity(2);
    const carol = makeIdentity(3);
    const dave = makeIdentity(4);
    let state = await roomOf([
      ['a', alice],
      ['b', bob],
      ['c', carol],
      ['d', dave],
    ]);
    const signal = (target: typeof bob, nonceByte: number) =>
      makeSignedSignalRaw({
        identity: alice,
        scope: ROOM,
        target: target.peerId,
        message: { type: 'sdp-offer', sdp: `offer-${nonceByte}` },
        now: NOW,
        nonceByte,
      });
    const toBobFirst = await signal(bob, 11);
    const toCarol = await signal(carol, 12);
    const toBobSecond = await signal(bob, 13);
    const toDave = await signal(dave, 14);

    const delivered = step(state, { kind: 'message', conn: 'a', raw: toBobFirst }, NOW);
    expect(delivered.effects).toEqual([{ kind: 'send', conn: 'b', wire: JSON.parse(toBobFirst) }]);
    state = delivered.state;
    state = step(state, { kind: 'closed', conn: 'b' }, NOW).state;
    state = step(state, { kind: 'closed', conn: 'c' }, NOW).state;

    const errors: unknown[] = [];
    for (const raw of [toCarol, toBobSecond, toDave]) {
      const result = step(state, { kind: 'message', conn: 'a', raw }, NOW);
      state = result.state;
      errors.push(...result.effects);
    }

    expect(errors).toEqual([
      {
        kind: 'send',
        conn: 'a',
        wire: {
          type: 'error',
          sender: 'server',
          payload: { code: ERR_TARGET_NOT_FOUND, nonceHex: nonceHexOf(toCarol) },
        },
      },
      {
        kind: 'send',
        conn: 'a',
        wire: {
          type: 'error',
          sender: 'server',
          payload: { code: ERR_TARGET_NOT_FOUND, nonceHex: nonceHexOf(toBobSecond) },
        },
      },
      { kind: 'send', conn: 'd', wire: JSON.parse(toDave) },
    ]);
  });

  it('被退回的 nonce 不記入已見表，同一則再送一次會再收到一次退回', async () => {
    const { alice, state } = await twoPeerRoom();
    const raw = await makeSignedSignalRaw({
      identity: alice,
      scope: ROOM,
      target: makeIdentity(3).peerId,
      message: { type: 'sdp-offer', sdp: 'offer' },
      now: NOW,
      nonceByte: 31,
    });
    const rejected = {
      kind: 'send',
      conn: 'a',
      wire: {
        type: 'error',
        sender: 'server',
        payload: { code: ERR_TARGET_NOT_FOUND, nonceHex: nonceHexOf(raw) },
      },
    };

    const first = step(state, { kind: 'message', conn: 'a', raw }, NOW);
    expect(first.effects).toEqual([rejected]);
    expect(first.state.seenSignalNonces.size).toBe(state.seenSignalNonces.size);
    expect(step(first.state, { kind: 'message', conn: 'a', raw }, NOW).effects).toEqual([rejected]);
  });

  it('簽章無效的訊息送給不在房內的對象時靜默丟棄、不回 target-not-found', async () => {
    const { alice, state } = await twoPeerRoom();
    const raw = await makeSignedSignalRaw({
      identity: alice,
      scope: ROOM,
      target: makeIdentity(3).peerId,
      message: { type: 'sdp-offer', sdp: 'offer' },
      now: NOW,
      nonceByte: 32,
    });
    const wire = JSON.parse(raw) as { signatureHex: string };
    const flipped = wire.signatureHex.startsWith('0') ? '1' : '0';
    const tampered = JSON.stringify({
      ...wire,
      signatureHex: `${flipped}${wire.signatureHex.slice(1)}`,
    });

    expect(step(state, { kind: 'message', conn: 'a', raw: tampered }, NOW).effects).toEqual([]);
  });

  it('已見表滿時回帶 nonceHex 的 relay-full、不轉發也不寫入已見表', async () => {
    const { alice, bob, state } = await twoPeerRoom();
    const full = new Map<string, number>();
    for (let index = 0; index < SIGNAL_NONCE_MAX_ENTRIES; index += 1)
      full.set(`filler ${index}`, NOW);
    const crowded = { ...state, seenSignalNonces: full };
    const raw = await makeSignedSignalRaw({
      identity: alice,
      scope: ROOM,
      target: bob.peerId,
      message: { type: 'sdp-offer', sdp: 'offer' },
      now: NOW,
      nonceByte: 33,
    });

    const result = step(crowded, { kind: 'message', conn: 'a', raw }, NOW);

    expect(result.effects).toEqual([
      {
        kind: 'send',
        conn: 'a',
        wire: {
          type: 'error',
          sender: 'server',
          payload: { code: ERR_RELAY_FULL, nonceHex: nonceHexOf(raw) },
        },
      },
    ]);
    expect(result.state.seenSignalNonces.size).toBe(SIGNAL_NONCE_MAX_ENTRIES);
    expect(result.state.seenSignalNonces.has(nonceKey(alice.peerId, nonceHexOf(raw)))).toBe(false);
  });

  it('已見表滿且項目都在時戳窗外時先剪除再轉發，已見表只剩本則', async () => {
    const { alice, bob, state } = await twoPeerRoom();
    const full = new Map<string, number>();
    for (let index = 0; index < SIGNAL_NONCE_MAX_ENTRIES; index += 1)
      full.set(`filler ${index}`, NOW);
    const later = NOW + TIMESTAMP_TOLERANCE_MS + 1;
    const raw = await makeSignedSignalRaw({
      identity: alice,
      scope: ROOM,
      target: bob.peerId,
      message: { type: 'sdp-offer', sdp: 'offer' },
      now: later,
      nonceByte: 36,
    });

    const result = step(
      { ...state, seenSignalNonces: full },
      { kind: 'message', conn: 'a', raw },
      later,
    );

    expect(result.effects).toHaveLength(1);
    expect(result.effects[0]).toMatchObject({ kind: 'send', conn: 'b' });
    expect((result.effects[0] as { wire: unknown }).wire).toEqual(JSON.parse(raw));
    expect([...result.state.seenSignalNonces.keys()]).toEqual([
      nonceKey(alice.peerId, nonceHexOf(raw)),
    ]);
  });

  it('已見表滿且項目時戳差恰等於容忍窗時保留項目：新 nonce 收到 relay-full，重送表內 nonce 靜默丟棄', async () => {
    const { alice, bob, state } = await twoPeerRoom();
    const resent = await makeSignedSignalRaw({
      identity: alice,
      scope: ROOM,
      target: bob.peerId,
      message: { type: 'sdp-offer', sdp: 'offer' },
      now: NOW,
      nonceByte: 37,
    });
    const full = new Map<string, number>([[nonceKey(alice.peerId, nonceHexOf(resent)), NOW]]);
    for (let index = 1; index < SIGNAL_NONCE_MAX_ENTRIES; index += 1)
      full.set(`filler ${index}`, NOW);
    const edge = NOW + TIMESTAMP_TOLERANCE_MS;
    const fresh = await makeSignedSignalRaw({
      identity: alice,
      scope: ROOM,
      target: bob.peerId,
      message: { type: 'sdp-offer', sdp: 'fresh' },
      now: edge,
      nonceByte: 38,
    });

    const first = step(
      { ...state, seenSignalNonces: full },
      { kind: 'message', conn: 'a', raw: fresh },
      edge,
    );
    expect(first.effects).toEqual([
      {
        kind: 'send',
        conn: 'a',
        wire: {
          type: 'error',
          sender: 'server',
          payload: { code: ERR_RELAY_FULL, nonceHex: nonceHexOf(fresh) },
        },
      },
    ]);
    expect(first.state.seenSignalNonces.size).toBe(SIGNAL_NONCE_MAX_ENTRIES);
    expect(step(first.state, { kind: 'message', conn: 'a', raw: resent }, edge).effects).toEqual(
      [],
    );
  });

  it('已見表滿時簽章無效的訊息收到 relay-full（表滿檢查先於驗章）', async () => {
    const { alice, bob, state } = await twoPeerRoom();
    const full = new Map<string, number>();
    for (let index = 0; index < SIGNAL_NONCE_MAX_ENTRIES; index += 1)
      full.set(`filler ${index}`, NOW);
    const raw = await makeSignedSignalRaw({
      identity: alice,
      scope: ROOM,
      target: bob.peerId,
      message: { type: 'sdp-offer', sdp: 'offer' },
      now: NOW,
      nonceByte: 35,
    });
    const wire = JSON.parse(raw) as { signatureHex: string };
    const flipped = wire.signatureHex.startsWith('0') ? '1' : '0';
    const tampered = JSON.stringify({
      ...wire,
      signatureHex: `${flipped}${wire.signatureHex.slice(1)}`,
    });

    const result = step(
      { ...state, seenSignalNonces: full },
      { kind: 'message', conn: 'a', raw: tampered },
      NOW,
    );

    expect(result.effects).toEqual([
      {
        kind: 'send',
        conn: 'a',
        wire: {
          type: 'error',
          sender: 'server',
          payload: { code: ERR_RELAY_FULL, nonceHex: nonceHexOf(raw) },
        },
      },
    ]);
    expect(result.state.seenSignalNonces.size).toBe(SIGNAL_NONCE_MAX_ENTRIES);
  });

  it('已見表滿時重送已見過的 nonce 靜默丟棄', async () => {
    const { alice, bob, state } = await twoPeerRoom();
    const raw = await makeSignedSignalRaw({
      identity: alice,
      scope: ROOM,
      target: bob.peerId,
      message: { type: 'sdp-offer', sdp: 'offer' },
      now: NOW,
      nonceByte: 34,
    });
    const full = new Map<string, number>([[nonceKey(alice.peerId, nonceHexOf(raw)), NOW]]);
    for (let index = 1; index < SIGNAL_NONCE_MAX_ENTRIES; index += 1)
      full.set(`filler ${index}`, NOW);

    expect(
      step({ ...state, seenSignalNonces: full }, { kind: 'message', conn: 'a', raw }, NOW).effects,
    ).toEqual([]);
  });

  it('已轉發過的 nonce 重送給已離房的對象時靜默丟棄、不回 target-not-found', async () => {
    const { alice, bob, state } = await twoPeerRoom();
    const raw = await makeSignedSignalRaw({
      identity: alice,
      scope: ROOM,
      target: bob.peerId,
      message: { type: 'sdp-offer', sdp: 'offer' },
      now: NOW,
      nonceByte: 21,
    });
    const delivered = step(state, { kind: 'message', conn: 'a', raw }, NOW).state;
    const left = step(delivered, { kind: 'closed', conn: 'b' }, NOW).state;

    expect(step(left, { kind: 'message', conn: 'a', raw }, NOW).effects).toEqual([]);
  });

  it('連線關閉使其餘成員收到 peer-left', async () => {
    const { alice, state } = await twoPeerRoom();
    const result = step(state, { kind: 'closed', conn: 'a' }, NOW);
    expect(result.state.peers.size).toBe(1);
    const left = result.effects.filter((e) => e.kind === 'send' && e.wire.type === 'peer-left');
    expect(left).toHaveLength(1);
    expect(left[0]!.kind === 'send' && left[0]!.conn).toBe('b');
    expect(
      left[0]!.kind === 'send' && (left[0]!.wire as { payload: { peerId: string } }).payload.peerId,
    ).toBe(alice.peerId);
  });

  it('leave 等同連線關閉，且伺服器主動關閉該連線（不留殭屍連線）', async () => {
    const { alice, state } = await twoPeerRoom();
    const raw = JSON.stringify({ type: 'leave', sender: alice.peerId, payload: {} });
    const result = step(state, { kind: 'message', conn: 'a', raw }, NOW);
    expect(result.state.peers.has('a')).toBe(false);
    expect(result.effects.some((e) => e.kind === 'send' && e.wire.type === 'peer-left')).toBe(true);
    expect(result.effects).toContainEqual({ kind: 'close', conn: 'a', code: ERR_LEFT });
  });

  it('被自我取代的舊連線其後 closed＝no-op（不減員、不發 peer-left）', async () => {
    const { alice, state } = await twoPeerRoom();
    let s = step(state, { kind: 'connected', conn: 'a2' }, NOW + 5_000).state;
    s = step(
      s,
      { kind: 'message', conn: 'a2', raw: await makeRegisterRaw(alice, ROOM, NOW + 5_000) },
      NOW + 5_000,
    ).state;
    const closedOld = step(s, { kind: 'closed', conn: 'a' }, NOW + 6_000);
    expect(closedOld.state.peers.size).toBe(2);
    expect(closedOld.effects).toEqual([]);
  });

  it('同一 signed envelope 只轉發一次，且不可跨 scope 重放', async () => {
    const { alice, bob, state } = await twoPeerRoom();
    const raw = await makeSignedSignalRaw({
      identity: alice,
      scope: ROOM,
      target: bob.peerId,
      message: { type: 'sdp-offer', sdp: 'offer' },
      now: NOW,
      nonceByte: 9,
    });

    const first = step(state, { kind: 'message', conn: 'a', raw }, NOW);
    expect(first.effects).toEqual([{ kind: 'send', conn: 'b', wire: JSON.parse(raw) }]);
    expect(step(first.state, { kind: 'message', conn: 'a', raw }, NOW).effects).toEqual([]);

    const otherRoom = { ...state, room: 'room:123e4567-e89b-42d3-b456-426614174001' };
    expect(step(otherRoom, { kind: 'message', conn: 'a', raw }, NOW).effects).toEqual([]);
  });
});

describe('step —— 房間頻道紀錄', () => {
  const ROOM_ID = ROOM.slice('room:'.length);
  const OTHER_ROOM_ID = '123e4567-e89b-42d3-a456-426614174001';

  it('紀錄的簽署者是送出者、房號是範圍的房號時原樣轉發給 target', async () => {
    const { alice, bob, state } = await twoPeerRoom();
    const raw = await makeSignedSignalRaw({
      identity: alice,
      scope: ROOM,
      target: bob.peerId,
      message: { type: 'room-record', record: makeRoomRecord(alice.peerId, ROOM_ID) },
      now: NOW,
    });
    const result = step(state, { kind: 'message', conn: 'a', raw }, NOW);
    expect(result.effects).toEqual([{ kind: 'send', conn: 'b', wire: JSON.parse(raw) }]);
  });

  it('target 是送出者自己時轉發回送出者的連線', async () => {
    const { alice, state } = await twoPeerRoom();
    const raw = await makeSignedSignalRaw({
      identity: alice,
      scope: ROOM,
      target: alice.peerId,
      message: { type: 'room-record', record: makeRoomRecord(alice.peerId, ROOM_ID) },
      now: NOW,
    });
    const result = step(state, { kind: 'message', conn: 'a', raw }, NOW);
    expect(result.effects).toEqual([{ kind: 'send', conn: 'a', wire: JSON.parse(raw) }]);
  });

  it('紀錄的簽署者不是送出者時不轉發', async () => {
    const { alice, bob, state } = await twoPeerRoom();
    const raw = makeRawSignalRaw({
      identity: alice,
      scope: ROOM,
      target: bob.peerId,
      message: { type: 'room-record', record: makeRoomRecord(bob.peerId, ROOM_ID) },
      now: NOW,
    });
    expect(step(state, { kind: 'message', conn: 'a', raw }, NOW).effects).toEqual([]);
  });

  it('紀錄的房號不是範圍的房號時不轉發', async () => {
    const { alice, bob, state } = await twoPeerRoom();
    const raw = makeRawSignalRaw({
      identity: alice,
      scope: ROOM,
      target: bob.peerId,
      message: { type: 'room-record', record: makeRoomRecord(alice.peerId, OTHER_ROOM_ID) },
      now: NOW,
    });
    expect(step(state, { kind: 'message', conn: 'a', raw }, NOW).effects).toEqual([]);
  });

  it('紀錄序列化後超過 ROOM_RECORD_MAX_BYTES 時不轉發，剛好在上限內時轉發', async () => {
    const { alice, bob, state } = await twoPeerRoom();
    const base = makeRoomRecord(alice.peerId, ROOM_ID, { pad: '' });
    const padTo = (bytes: number) =>
      makeRoomRecord(alice.peerId, ROOM_ID, {
        pad: 'x'.repeat(bytes - new TextEncoder().encode(JSON.stringify(base)).byteLength),
      });
    const send = (record: unknown, nonceByte: number) =>
      makeRawSignalRaw({
        identity: alice,
        scope: ROOM,
        target: bob.peerId,
        message: { type: 'room-record', record },
        now: NOW,
        nonceByte,
      });
    const atLimit = padTo(ROOM_RECORD_MAX_BYTES);
    expect(new TextEncoder().encode(JSON.stringify(atLimit)).byteLength).toBe(
      ROOM_RECORD_MAX_BYTES,
    );
    const fits = send(atLimit, 21);
    expect(step(state, { kind: 'message', conn: 'a', raw: fits }, NOW).effects).toEqual([
      { kind: 'send', conn: 'b', wire: JSON.parse(fits) },
    ]);
    const over = send(padTo(ROOM_RECORD_MAX_BYTES + 1), 22);
    expect(step(state, { kind: 'message', conn: 'a', raw: over }, NOW).effects).toEqual([]);
  });

  it('紀錄多一個欄位時不轉發', async () => {
    const { alice, bob, state } = await twoPeerRoom();
    const raw = makeRawSignalRaw({
      identity: alice,
      scope: ROOM,
      target: bob.peerId,
      message: {
        type: 'room-record',
        record: { ...makeRoomRecord(alice.peerId, ROOM_ID), extra: 1 },
      },
      now: NOW,
    });
    expect(step(state, { kind: 'message', conn: 'a', raw }, NOW).effects).toEqual([]);
  });
});
