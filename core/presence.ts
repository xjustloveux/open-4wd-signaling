/**
 * POST /presence 的請求解析與在線判定，Node 與 Worker 共用。
 * 每筆查詢只回答指定 PeerId 是否已在該房間註冊，不回傳房內其他成員。
 */
import { PRESENCE_MAX_QUERIES } from './constants';
import { isSignalingScope, type PeerId } from './protocol';
import type { RoomState } from './state';

const MAX_PEER_ID_LENGTH = 256;

/** 一筆在線查詢：canonical signaling scope 與要查的 PeerId。 */
export interface PresenceQuery {
  readonly room: string;
  readonly peerId: PeerId;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === expected.length && keys.every((key) => expected.includes(key));
}

/**
 * 解析 `{ queries: [{ room, peerId }] }`：查詢數 1 至 PRESENCE_MAX_QUERIES、房號為 canonical
 * scope、PeerId 為 1 至 256 字元的字串，且不含其他欄位；不符時回傳 null。
 */
export function parsePresenceRequest(text: string): PresenceQuery[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !exactKeys(parsed, ['queries'])) return null;
  const queries = parsed['queries'];
  if (!Array.isArray(queries) || queries.length === 0 || queries.length > PRESENCE_MAX_QUERIES)
    return null;
  const result: PresenceQuery[] = [];
  for (const item of queries) {
    if (!isRecord(item) || !exactKeys(item, ['room', 'peerId'])) return null;
    const room = item['room'];
    const peerId = item['peerId'];
    if (
      !isSignalingScope(room) ||
      typeof peerId !== 'string' ||
      peerId.length === 0 ||
      peerId.length > MAX_PEER_ID_LENGTH
    )
      return null;
    result.push({ room, peerId: peerId as PeerId });
  }
  return result;
}

/** 指定 PeerId 是否在房間的已註冊名單內；只連線未註冊的連線不計入。 */
export function isPeerRegistered(state: RoomState | null | undefined, peerId: PeerId): boolean {
  if (state === null || state === undefined) return false;
  for (const entry of state.peers.values()) if (entry.peerId === peerId) return true;
  return false;
}
