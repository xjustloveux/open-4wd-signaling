/** 測試用：以 Ed25519 私鑰產生合法的 register wire JSON 字串。 */
import { ed25519 } from '@noble/curves/ed25519.js';
import {
  buildRegisterProof,
  buildSignedMessage,
  publicKeyToPeerId,
  signSignalEnvelope,
  type PeerId,
  type SignalMessage,
  type SignalRoomRecord,
  type Signature,
} from './protocol';

export interface TestIdentity {
  readonly peerId: PeerId;
  readonly privateKey: Uint8Array;
}

export function makeIdentity(seedByte: number): TestIdentity {
  const privateKey = new Uint8Array(32).fill(seedByte);
  return { peerId: publicKeyToPeerId(ed25519.getPublicKey(privateKey)), privateKey };
}

export async function makeRegisterRaw(
  identity: TestIdentity,
  room: string,
  now: number,
): Promise<string> {
  const proof = await buildRegisterProof(
    identity.peerId,
    room,
    (message) => ed25519.sign(message, identity.privateKey) as Signature,
    now,
  );
  return JSON.stringify({
    type: 'register',
    sender: identity.peerId,
    payload: { peerId: identity.peerId, proof },
  });
}

export async function makeSignedSignalRaw(input: {
  readonly identity: TestIdentity;
  readonly scope: string;
  readonly target: PeerId;
  readonly message: SignalMessage;
  readonly now: number;
  readonly nonceByte?: number;
}): Promise<string> {
  return JSON.stringify(
    await signSignalEnvelope(
      {
        scope: input.scope,
        target: input.target,
        message: input.message,
        now: input.now,
        nonce: new Uint8Array(16).fill(input.nonceByte ?? 1),
      },
      (message) => Promise.resolve(ed25519.sign(message, input.identity.privateKey) as Signature),
      input.identity.peerId,
    ),
  );
}

/**
 * 以封套簽章格式直接組出 signal-v1 wire JSON 字串，訊息內容原樣放入、不做送出端的格式與綁定檢查；
 * 用來測試伺服器自己的檢核。
 */
export function makeRawSignalRaw(input: {
  readonly identity: TestIdentity;
  readonly scope: string;
  readonly target: PeerId;
  readonly message: unknown;
  readonly now: number;
  readonly nonceByte?: number;
}): string {
  const payload = {
    type: 'signal-v1',
    scope: input.scope,
    target: input.target,
    message: input.message,
  };
  const nonce = new Uint8Array(16).fill(input.nonceByte ?? 1);
  const signature = ed25519.sign(
    buildSignedMessage(payload, input.now, nonce, input.identity.peerId),
    input.identity.privateKey,
  );
  const hex = (bytes: Uint8Array): string =>
    [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return JSON.stringify({
    ...payload,
    timestamp: input.now,
    nonceHex: hex(nonce),
    signer: input.identity.peerId,
    signatureHex: hex(signature),
  });
}

/** 房號為 roomId、由 signer 簽署的房間頻道紀錄（紀錄本身的簽章由收件的客戶端驗證）。 */
export function makeRoomRecord(
  signer: PeerId,
  roomId: string,
  extra: Readonly<Record<string, unknown>> = {},
): SignalRoomRecord {
  return {
    payload: { type: 'room-announce', roomId, ...extra },
    timestamp: 1,
    signer,
    nonce: 'A'.repeat(22),
    signature: 'A'.repeat(86),
  };
}
