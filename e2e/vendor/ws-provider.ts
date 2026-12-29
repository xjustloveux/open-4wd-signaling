/**
 * WebSocket signaling provider。所有相容端點共用 scoped v1 wire：
 * `GET /ws?room=<canonical-scope>`，server 只轉發帶 target 的點對點訊息。
 * WebSocket 工廠可注入測試假件；wire＝JSON（無二進位欄位）。
 */
import type {
  PeerId,
  Result,
  SignalMessage,
  Signature,
  SignalingProvider,
  SignalingSession,
} from '@open4wd/interfaces';
import { err, ok } from '@open4wd/interfaces';
import { Network } from '@open4wd/system-constants';
import { buildRegisterProof } from './register-auth';
import {
  decodeSignedSignalWire,
  isSignalingScope,
  signSignalEnvelope,
  verifySignalEnvelope,
} from './signal-envelope';
import type { SignalingWire } from './wire';
import { parseSignalingWire } from './wire-parser';
import { createSignalingSessionObservers, type UndeliveredSignalSource } from './session-observers';

/** 伺服器未轉發 signal 時的錯誤碼：目標不在房域、已見表達到上限。 */
const SIGNAL_NOT_RELAYED_CODES: ReadonlySet<string> = new Set(['target-not-found', 'relay-full']);
/** 等待對應退回的已送出 signal 上限筆數。 */
const PENDING_SIGNAL_MAX = 256;

/** WebSocketSignalingProvider 所需的最小瀏覽器 socket 表面。 */
export interface WebSocketLike {
  send(data: string): void;
  close(): void;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  onerror: (() => void) | null;
}

/** 單一 scoped WebSocket signaling 端點的工廠、優先序與身分設定。 */
export interface WsProviderConfig {
  /** scoped v1 provider 的穩定識別；providerName 僅供顯示相容。 */
  providerId?: string;
  /** 維運者可讀名稱；不代表不同協議或固定部署層級。 */
  providerName?: string;
  /** 越小越優先；由設定中的端點順序決定。 */
  priority: number;
  /** scope 通道 URL（如 `wss://…/ws?room=<canonical-scope>`） */
  wsUrl: (room: string) => string;
  createWebSocket: (url: string) => WebSocketLike;
  /** register 後等 room-state 的逾時（預設 HANDSHAKE_TIMEOUT_MS；測試可縮） */
  registerTimeoutMs?: number;
  /**
   * register 簽章埠（身分私鑰）：供給時每次 register 產 proof（簽 {peerId,
   * room, timestamp, nonce}）；server 驗無效即拒。未供給＝無 proof（server 政策裁）
   */
  sign?: (message: Uint8Array) => Promise<Signature> | Signature;
}

/** 使用帶簽章 signal-v1 wire 建立 scoped signaling session 的 WebSocket provider。 */
export class WebSocketSignalingProvider implements SignalingProvider {
  readonly providerId: string;
  readonly providerName: string;
  readonly priority: number;

  /** 連線後等待 server room-state 確認 register 的時間上限。 */
  private readonly registerTimeoutMs: number;

  constructor(
    /** 保存 WebSocket endpoint、逾時與健康檢查設定，建立後不在 session 間變更。 */ private readonly config: WsProviderConfig,
  ) {
    this.providerId = config.providerId ?? config.providerName ?? 'websocket';
    this.providerName = config.providerName ?? this.providerId;
    this.priority = config.priority;
    this.registerTimeoutMs = config.registerTimeoutMs ?? Network.signaling.HANDSHAKE_TIMEOUT_MS;
  }

  /**
   * 開啟指定房間的 WebSocket 信令 session，驗證握手後隔離其訊息與關閉生命週期。signal 中止時關閉連線並以失敗結束，中止之後
   * 不送出註冊。
   */
  async openSession(input: {
    readonly localPeerId: PeerId;
    readonly scope: string;
    readonly signal?: AbortSignal;
  }): Promise<Result<SignalingSession>> {
    if (!isSignalingScope(input.scope)) return err(new Error('signaling scope 無效'));
    const sign = this.config.sign;
    if (sign === undefined) return err(new Error('signaling session 缺少身分簽章埠'));

    const proof = await buildRegisterProof(input.localPeerId, input.scope, sign, Date.now());
    if (input.signal?.aborted === true) return err(new Error('signaling session 開啟已取消'));
    let socket: WebSocketLike;
    try {
      socket = this.config.createWebSocket(this.config.wsUrl(input.scope));
    } catch (error) {
      return err(new Error(`WebSocket 建立失敗: ${String(error)}`));
    }

    const registered = await new Promise<Result<Extract<SignalingWire, { type: 'room-state' }>>>(
      (resolve) => {
        let settled = false;
        const settle = (result: Result<Extract<SignalingWire, { type: 'room-state' }>>): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          input.signal?.removeEventListener('abort', onAbort);
          resolve(result);
        };
        const onAbort = (): void => {
          socket.close();
          settle(err(new Error('signaling session 開啟已取消')));
        };
        input.signal?.addEventListener('abort', onAbort);
        const timer = setTimeout(() => {
          socket.close();
          settle(err(new Error('signaling register 逾時')));
        }, this.registerTimeoutMs);
        socket.onerror = () => settle(err(new Error('WebSocket 連線錯誤')));
        socket.onclose = () => settle(err(new Error('WebSocket 提前關閉')));
        socket.onopen = () => {
          if (settled) return;
          const register: SignalingWire = {
            type: 'register',
            sender: input.localPeerId,
            payload: { peerId: input.localPeerId, proof },
          };
          socket.send(JSON.stringify(register));
        };
        socket.onmessage = (event) => {
          const wire = parseSignalingWire(event.data);
          if (wire?.type === 'room-state') settle(ok(wire));
          else if (wire?.type === 'error')
            settle(err(new Error(`signaling 拒絕: ${wire.payload.code}`)));
        };
      },
    );
    if (!registered.ok) return registered;

    let open = true;
    const peers = new Set<PeerId>(registered.value.payload.peers);
    const joinedHandlers = new Set<(peer: PeerId) => void>();
    const leftHandlers = new Set<(peer: PeerId) => void>();
    const closeHandlers = new Set<() => void>();
    const handlers = new Set<
      (from: PeerId, message: SignalMessage, meta: { readonly nonce: string }) => void
    >();
    const undeliveredHandlers = new Set<(target: PeerId, message: SignalMessage) => void>();
    // 已送出的 signal，以 nonceHex 為鍵、依送出順序排列；未轉發錯誤（target-not-found、relay-full）帶回的
    // nonceHex 對到其中一則。
    const pending = new Map<
      string,
      { readonly target: PeerId; readonly message: SignalMessage; readonly at: number }
    >();
    const prunePending = (now: number): void => {
      for (const [nonceHex, entry] of pending) {
        if (
          pending.size <= PENDING_SIGNAL_MAX &&
          now - entry.at <= Network.signaling.HANDSHAKE_TIMEOUT_MS
        )
          return;
        pending.delete(nonceHex);
      }
    };
    const takeRejected = (
      nonceHex: string | undefined,
    ): { target: PeerId; message: SignalMessage } | null => {
      prunePending(Date.now());
      if (nonceHex === undefined) return null;
      const entry = pending.get(nonceHex);
      if (entry === undefined) return null;
      pending.delete(nonceHex);
      return entry;
    };
    const seen = new Set<string>();
    const seenOrder: string[] = [];
    let explicitlyClosed = false;
    let closeNotified = false;
    const remember = (key: string): boolean => {
      if (seen.has(key)) return false;
      seen.add(key);
      seenOrder.push(key);
      if (seenOrder.length > 4096) {
        const oldest = seenOrder.shift();
        if (oldest !== undefined) seen.delete(oldest);
      }
      return true;
    };
    const markUnexpectedClose = (): void => {
      open = false;
      if (explicitlyClosed || closeNotified) return;
      closeNotified = true;
      for (const handler of [...closeHandlers]) handler();
    };
    socket.onclose = markUnexpectedClose;
    socket.onerror = markUnexpectedClose;
    socket.onmessage = (event) => {
      const wire = parseSignalingWire(event.data);
      if (wire?.type === 'peer-joined') {
        if (!peers.has(wire.payload.peerId)) {
          peers.add(wire.payload.peerId);
          for (const handler of [...joinedHandlers]) handler(wire.payload.peerId);
        }
        return;
      }
      if (wire?.type === 'peer-left') {
        if (peers.delete(wire.payload.peerId))
          for (const handler of [...leftHandlers]) handler(wire.payload.peerId);
        return;
      }
      if (wire?.type === 'error') {
        if (!SIGNAL_NOT_RELAYED_CODES.has(wire.payload.code)) return;
        const rejected = takeRejected(wire.payload.nonceHex);
        if (rejected !== null)
          for (const handler of [...undeliveredHandlers])
            handler(rejected.target, rejected.message);
        return;
      }
      if (wire?.type !== 'signal-v1') return;
      const signed = decodeSignedSignalWire(wire);
      if (
        signed === null ||
        signed.payload.scope !== input.scope ||
        signed.payload.target !== input.localPeerId ||
        !verifySignalEnvelope(signed, Date.now()) ||
        !remember(`${signed.signer} ${wire.nonceHex}`)
      )
        return;
      for (const handler of [...handlers])
        handler(signed.signer, signed.payload.message, { nonce: wire.nonceHex });
    };

    const observers = createSignalingSessionObservers(
      { messages: handlers, joined: joinedHandlers, left: leftHandlers, close: closeHandlers },
      () => !open && closeNotified,
    );
    const session: SignalingSession & UndeliveredSignalSource = {
      providerId: this.providerId,
      scope: input.scope,
      get peers() {
        return [...peers];
      },
      send: async (target, message) => {
        if (!open) return err(new Error('signaling session 已關閉'));
        try {
          const nonce = new Uint8Array(16);
          crypto.getRandomValues(nonce);
          const wire = await signSignalEnvelope(
            {
              scope: input.scope,
              target,
              message,
              now: Date.now(),
              nonce,
            },
            async (bytes) => new Uint8Array(await sign(bytes)),
            input.localPeerId,
          );
          const now = Date.now();
          pending.set(wire.nonceHex, { target, message, at: now });
          prunePending(now);
          try {
            socket.send(JSON.stringify(wire));
          } catch (error) {
            pending.delete(wire.nonceHex);
            throw error;
          }
          return ok(undefined);
        } catch (error) {
          return err(new Error(`signaling 傳送失敗: ${String(error)}`));
        }
      },
      ...observers,
      onUndelivered: (handler: (target: PeerId, message: SignalMessage) => void) => {
        undeliveredHandlers.add(handler);
        return () => undeliveredHandlers.delete(handler);
      },
      isOpen: () => open,
      close: () => {
        if (explicitlyClosed) return Promise.resolve();
        explicitlyClosed = true;
        open = false;
        handlers.clear();
        undeliveredHandlers.clear();
        pending.clear();
        joinedHandlers.clear();
        leftHandlers.clear();
        closeHandlers.clear();
        socket.close();
        return Promise.resolve();
      },
    };
    return ok(session);
  }

  /** 判斷 endpoint 設定與最近連線狀態是否仍允許建立新 session。 */
  async isHealthy(): Promise<boolean> {
    // scoped v1 不存在可安全探測的全域 lobby；真正可用性由 openSession 的有限重試判定。
    return true;
  }
}
