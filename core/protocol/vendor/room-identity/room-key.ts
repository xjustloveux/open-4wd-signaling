/**
 * 一間房的識別：房號加上最初房主（世代 0）的身分。同一房號由不同的最初房主開啟時是各自獨立的房間。
 */
import type { PeerId } from '@open4wd/interfaces';
import { type RoomId } from './room-id';

/** 一間房的房號與最初房主。 */
export interface RoomAddress {
  readonly roomId: RoomId;
  readonly founderPeerId: PeerId;
}

declare const ROOM_KEY_BRAND: unique symbol;

/** 房號與最初房主組成的索引鍵。 */
export type RoomKey = string & { readonly [ROOM_KEY_BRAND]: true };

/** 房號的字元數；鍵的前段為房號。 */
const ROOM_ID_LENGTH = 36;

/** 一間房的索引鍵。 */
export const roomKeyOf = ({ roomId, founderPeerId }: RoomAddress): RoomKey =>
  `${roomId}/${founderPeerId}` as RoomKey;

/** 由索引鍵取回房號與最初房主。 */
export const roomAddressOf = (room: RoomKey): RoomAddress => ({
  roomId: room.slice(0, ROOM_ID_LENGTH) as RoomId,
  founderPeerId: room.slice(ROOM_ID_LENGTH + 1) as PeerId,
});
