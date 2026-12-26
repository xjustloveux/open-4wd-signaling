import { describe, expect, it } from 'vitest';
import { PRESENCE_MAX_QUERIES } from './constants';
import { isPeerRegistered, parsePresenceRequest } from './presence';
import { emptyRoom, type RoomState } from './state';
import type { PeerId, Timestamp } from './protocol';
import { makeIdentity } from './test-support';

const SCOPE = 'room:123e4567-e89b-42d3-a456-426614174000';
const OTHER_SCOPE = 'room:123e4567-e89b-42d3-b456-426614174001';
const host = makeIdentity(41).peerId;

const query = (room = SCOPE, peerId: string = host) => ({ room, peerId });

describe('parsePresenceRequest', () => {
  it('依序回傳每筆房號與 PeerId', () => {
    expect(
      parsePresenceRequest(JSON.stringify({ queries: [query(), query(OTHER_SCOPE, 'peer-b')] })),
    ).toEqual([query(), query(OTHER_SCOPE, 'peer-b')]);
  });

  it(`接受 ${PRESENCE_MAX_QUERIES} 筆，超過即拒絕`, () => {
    const queries = Array.from({ length: PRESENCE_MAX_QUERIES }, () => query());
    expect(parsePresenceRequest(JSON.stringify({ queries }))).toHaveLength(PRESENCE_MAX_QUERIES);
    expect(parsePresenceRequest(JSON.stringify({ queries: [...queries, query()] }))).toBeNull();
  });

  it.each([
    ['不是 JSON', '{'],
    ['null', 'null'],
    ['不是物件', JSON.stringify([query()])],
    ['多出欄位', JSON.stringify({ queries: [query()], extra: true })],
    ['queries 不是陣列', JSON.stringify({ queries: query() })],
    ['queries 為空', JSON.stringify({ queries: [] })],
    ['單筆不是物件', JSON.stringify({ queries: ['x'] })],
    ['單筆為 null', JSON.stringify({ queries: [null] })],
    ['單筆多出欄位', JSON.stringify({ queries: [{ ...query(), extra: 1 }] })],
    ['房號不是 canonical scope', JSON.stringify({ queries: [query('lobby')] })],
    ['房號不是字串', JSON.stringify({ queries: [{ room: 1, peerId: host }] })],
    ['PeerId 為空字串', JSON.stringify({ queries: [query(SCOPE, '')] })],
    ['PeerId 超過 256 字元', JSON.stringify({ queries: [query(SCOPE, 'p'.repeat(257))] })],
    ['PeerId 不是字串', JSON.stringify({ queries: [{ room: SCOPE, peerId: 7 }] })],
  ])('拒絕：%s', (_name, text) => {
    expect(parsePresenceRequest(text)).toBeNull();
  });

  it('接受 256 字元的 PeerId', () => {
    expect(
      parsePresenceRequest(JSON.stringify({ queries: [query(SCOPE, 'p'.repeat(256))] })),
    ).toHaveLength(1);
  });
});

describe('isPeerRegistered', () => {
  const withPeers = (...peerIds: string[]): RoomState => ({
    ...emptyRoom(SCOPE),
    peers: new Map(
      peerIds.map((peerId, index) => [
        `c${index}`,
        { peerId: peerId as PeerId, lastSeenAt: 0 as Timestamp },
      ]),
    ),
  });

  it('房間名單含該 PeerId 時為 true', () => {
    expect(isPeerRegistered(withPeers('a', host), host as PeerId)).toBe(true);
  });

  it('名單不含、房間不存在時為 false', () => {
    expect(isPeerRegistered(withPeers('a'), host as PeerId)).toBe(false);
    expect(isPeerRegistered(undefined, host as PeerId)).toBe(false);
  });

  it('只連線未註冊的連線不算在線', () => {
    const pendingOnly: RoomState = {
      ...emptyRoom(SCOPE),
      pending: new Map([['c0', 0 as Timestamp]]),
    };
    expect(isPeerRegistered(pendingOnly, host as PeerId)).toBe(false);
  });
});
