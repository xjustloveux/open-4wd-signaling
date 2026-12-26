import {
  ERR_REGISTER_REJECTED,
  MESSAGE_RATE_LIMIT_PER_MIN,
  PEER_TIMEOUT_MS,
  REGISTER_DEADLINE_MS,
  TIMESTAMP_TOLERANCE_MS,
} from '../../core/constants';
import { isPeerRegistered } from '../../core/presence';
import { checkRate } from '../../core/rate-limit';
import { step, type Effect } from '../../core/room';
import {
  emptyRoom,
  isRoomEmpty,
  nonceKey,
  type ConnId,
  type PeerEntry,
  type RoomState,
} from '../../core/state';
import { isSignalingScope, type PeerId, type Timestamp } from '../../core/protocol';
import type { HibernatableWebSocket, RoomDurableObjectContext, WorkerEnv } from './env';
import { INTERNAL_AUTH_HEADER, verifyInternalAuthToken } from './rate-limit';
import { parseSocketAttachment, type SocketAttachment } from './socket-state';
import { clearStorageWhenExpired, storageCleanupTime } from './storage-cleanup';

interface PeerRow extends Record<string, unknown> {
  conn_id: string;
  peer_id: string;
  registration_order: number;
}

interface NonceRow extends Record<string, unknown> {
  signer: string;
  nonce_hex: string;
  timestamp: number;
}

const CLOSE_POLICY_VIOLATION = 1008;
const PERSISTED_NONCE_TABLES = ['register_nonce'] as const;

interface RuntimeWebSocketPair {
  readonly 0: HibernatableWebSocket;
  readonly 1: HibernatableWebSocket;
}

declare const WebSocketPair: new () => RuntimeWebSocketPair;

function splitNonceKey(key: string): [string, string] {
  const separator = key.lastIndexOf(' ');
  if (separator <= 0 || separator === key.length - 1)
    throw new TypeError('invalid persisted nonce key');
  return [key.slice(0, separator), key.slice(separator + 1)];
}

function asMessageText(message: string | ArrayBuffer): string | null {
  if (typeof message === 'string') return message;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(message);
  } catch {
    return null;
  }
}

/**
 * 每個 instance 對應一個 canonical signaling scope。
 *
 * WebSocket attachment 保存喚醒所需的連線資料；註冊順序與 register nonce 使用 SQLite，
 * 所以 isolate 被回收後也能 fail-closed。signal nonce 只保存在本行程記憶體的已見表，
 * 喚醒後的新行程以空的已見表開始。SQL 永不保存 SDP、ICE 或 TURN credential。
 */
export class RoomDurableObject {
  /** 依連線識別保存目前喚醒行程內的 WebSocket 物件。 */
  private readonly sockets = new Map<ConnId, HibernatableWebSocket>();
  /** 保存目前房間狀態；尚無有效連線時為空值。 */
  private state: RoomState | null = null;
  /** 資料表是否已建立並已從持久狀態恢復房間；行程啟動與儲存清空之後為 false。 */
  private storageReady = false;
  /**
   * 本行程排定、還沒觸發的 alarm 時間；行程啟動後還沒由本行程排程、alarm 已觸發，或儲存收尾
   * 自行重排之後為空值，此時有房間狀態的下一次排程一定呼叫 setAlarm。
   */
  private alarmAt: number | null = null;

  /** 喚醒時已有 WebSocket 才立即恢復房間；沒有連線的 instance 等到第一次需要儲存時才建立資料表。 */
  constructor(
    private readonly ctx: RoomDurableObjectContext,
    readonly env: WorkerEnv,
    private readonly now: () => number = Date.now,
  ) {
    if (this.ctx.getWebSockets().length > 0) this.ensureStorage();
  }

  /**
   * 儲存路徑的唯一入口：本行程還沒建立資料表時（行程第一次呼叫，或儲存清空之後）建立資料表、
   * 清理過期 nonce、恢復房間狀態、刪除對應不到存活連線的 room_peer 列並排程 alarm，其餘呼叫
   * 不做任何事。建構子（喚醒時已有連線）、
   * 接受連線與 alarm 呼叫本入口；房間狀態只在本入口或接受連線之後出現，訊息與關閉處理在房間
   * 狀態為空值時直接返回，所以兩者寫入 SQL 時資料表已經建立。
   */
  private ensureStorage(): void {
    if (this.storageReady) return;
    this.createSchema();
    this.restore();
    this.storageReady = true;
    this.scheduleAlarm();
  }

  /** 處理 Worker 轉來的在線查詢；其餘請求驗證 WebSocket upgrade 與房間 scope 後接受新連線。 */
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const scope = url.searchParams.get('room');
    if (request.method === 'POST' && url.pathname === '/presence')
      return this.answerPresence(request, scope);
    if (
      request.method !== 'GET' ||
      request.headers.get('Upgrade')?.toLowerCase() !== 'websocket' ||
      scope === null ||
      !isSignalingScope(scope)
    )
      return new Response(null, { status: 400 });
    if (this.state !== null && this.state.room !== scope)
      return new Response(null, { status: 409 });

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.acceptSocket(server, scope, crypto.randomUUID(), this.now());
    return new Response(null, {
      status: 101,
      webSocket: client,
    } as ResponseInit & { webSocket: HibernatableWebSocket });
  }

  /**
   * 回答指定 PeerId 是否在本房間的已註冊名單內：驗證以房間 scope 為 bucket 的內部 presence 權杖後，
   * 只讀記憶體內的房間狀態，不接受連線、不執行 SQL、不排 alarm、不送訊息；
   * 沒有連線的 instance 回答查詢時不建立資料表。
   */
  private async answerPresence(request: Request, scope: string | null): Promise<Response> {
    const secret = this.env.INTERNAL_HMAC_SECRET;
    if (secret === undefined || secret === '')
      return Response.json({ error: 'not-configured' }, { status: 503 });
    if (scope === null || !isSignalingScope(scope))
      return Response.json({ error: 'invalid-request' }, { status: 400 });
    if (
      !(await verifyInternalAuthToken({
        token: request.headers.get(INTERNAL_AUTH_HEADER),
        secret,
        purpose: 'presence',
        bucket: scope,
        now: this.now(),
      }))
    )
      return Response.json({ error: 'forbidden' }, { status: 403 });
    if (this.state !== null && this.state.room !== scope)
      return Response.json({ error: 'scope-mismatch' }, { status: 409 });
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: 'invalid-request' }, { status: 400 });
    }
    if (body === null || Object.keys(body as object).length !== 1)
      return Response.json({ error: 'invalid-request' }, { status: 400 });
    const peerId = (body as { peerId?: unknown }).peerId;
    if (typeof peerId !== 'string' || peerId.length === 0)
      return Response.json({ error: 'invalid-request' }, { status: 400 });
    return Response.json({ present: isPeerRegistered(this.state, peerId as PeerId) });
  }

  /**
   * 由 fetch upgrade 路徑呼叫；公開成 adapter operation，讓單元測試不必模擬
   * Node 不支援的 HTTP 101 Response。
   */
  acceptSocket(
    socket: HibernatableWebSocket,
    scope: string,
    connId: string,
    connectedAt = this.now(),
  ): void {
    const currentScope = this.state?.room;
    if (
      !Number.isSafeInteger(connectedAt) ||
      connId.length === 0 ||
      connId.length > 128 ||
      !isSignalingScope(scope) ||
      (currentScope !== undefined && currentScope !== scope)
    ) {
      socket.close(CLOSE_POLICY_VIOLATION, ERR_REGISTER_REJECTED);
      return;
    }
    this.ensureStorage();

    const attachment: SocketAttachment = {
      version: 1,
      connId,
      scope,
      peerId: null,
      connectedAt,
      lastAliveAt: connectedAt,
      messageRateCount: 0,
      messageRateWindowStart: connectedAt,
    };
    socket.serializeAttachment(attachment);
    this.ctx.acceptWebSocket(socket);
    this.sockets.set(connId, socket);

    const before = this.state ?? emptyRoom(scope);
    this.state = step(before, { kind: 'connected', conn: connId }, connectedAt as Timestamp).state;
    this.scheduleAlarm();
  }

  /** 將已喚醒 WebSocket 訊息交由核心狀態機處理並持久化。 */
  webSocketMessage(socket: HibernatableWebSocket, message: string | ArrayBuffer): void {
    const attachment = parseSocketAttachment(socket.deserializeAttachment());
    const raw = asMessageText(message);
    if (attachment === null || raw === null || this.state?.room !== attachment.scope) return;

    const now = this.now() as Timestamp;
    const messageRate = checkRate(
      {
        count: attachment.messageRateCount,
        windowStart: attachment.messageRateWindowStart,
      },
      now,
      MESSAGE_RATE_LIMIT_PER_MIN,
    );
    const rateAttachment: SocketAttachment = {
      ...attachment,
      messageRateCount: messageRate.window.count,
      messageRateWindowStart: messageRate.window.windowStart,
    };
    socket.serializeAttachment(rateAttachment);
    if (!messageRate.allowed) return;

    const alive = step(this.state, { kind: 'alive', conn: attachment.connId }, now).state;
    socket.serializeAttachment({ ...rateAttachment, lastAliveAt: now });

    const result = step(alive, { kind: 'message', conn: attachment.connId, raw }, now);
    if (!this.persistTransition(alive, result.state)) return;
    this.state = result.state;
    this.refreshAttachments();
    this.deliver(result.effects);
    this.scheduleAlarm();
  }

  /** 在 WebSocket 正常關閉時移除連線並更新房間狀態。 */
  webSocketClose(socket: HibernatableWebSocket): void {
    this.removeSocket(socket);
  }

  /** 在 WebSocket 錯誤時移除連線並更新房間狀態。 */
  webSocketError(socket: HibernatableWebSocket): void {
    this.removeSocket(socket);
  }

  /**
   * Cloudflare alarm handler：房間有連線時執行核心 tick，回收逾時未註冊或失聯的連線、剪除時戳窗外的
   * nonce 並刪除到期的 register nonce 列，處理完後依需要排下一次 alarm；房間沒有連線時執行儲存收尾，
   * 所有 register nonce 到期後清空整個物件儲存，下一條連線重新建立資料表。
   */
  async alarm(): Promise<void> {
    this.alarmAt = null;
    this.ensureStorage();
    if (this.state === null || isRoomEmpty(this.state)) {
      if (!(await clearStorageWhenExpired(this.ctx.storage, PERSISTED_NONCE_TABLES, this.now())))
        return;
      this.state = null;
      this.sockets.clear();
      this.storageReady = false;
      return;
    }
    const now = this.now() as Timestamp;
    const before = this.state;
    let present = before;
    const runtimeSockets = new Map<
      ConnId,
      { socket: HibernatableWebSocket; attachment: SocketAttachment }
    >();
    for (const socket of this.ctx.getWebSockets()) {
      const attachment = parseSocketAttachment(socket.deserializeAttachment());
      if (
        attachment !== null &&
        attachment.scope === before.room &&
        !runtimeSockets.has(attachment.connId)
      )
        runtimeSockets.set(attachment.connId, { socket, attachment });
    }
    for (const connId of before.peers.keys()) {
      const live = runtimeSockets.get(connId);
      if (live === undefined) continue;
      present = step(present, { kind: 'alive', conn: connId }, now).state;
      live.socket.serializeAttachment({ ...live.attachment, lastAliveAt: now });
    }
    const result = step(present, { kind: 'tick' }, now);
    if (!this.persistTransition(before, result.state)) return;
    this.ctx.storage.sql.exec('DELETE FROM register_nonce WHERE expires_at < ?', now);
    this.state = result.state;
    this.refreshAttachments();
    this.deliver(result.effects);
    this.scheduleAlarm();
  }

  /** 建立房間連線與重放 nonce 所需的持久資料表。 */
  private createSchema(): void {
    const sql = this.ctx.storage.sql;
    sql.exec(`
      CREATE TABLE IF NOT EXISTS room_peer (
        conn_id TEXT PRIMARY KEY,
        peer_id TEXT NOT NULL UNIQUE,
        registration_order INTEGER NOT NULL UNIQUE
      )
    `);
    sql.exec(`
      CREATE TABLE IF NOT EXISTS register_nonce (
        signer TEXT NOT NULL,
        nonce_hex TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (signer, nonce_hex)
      )
    `);
    sql.exec('CREATE INDEX IF NOT EXISTS register_nonce_expiry ON register_nonce(expires_at)');
  }

  /**
   * 從 WebSocket attachments 與 SQL 恢復可驗證的房間狀態；register nonce 從 SQL 載入，
   * signal nonce 已見表以空表開始。恢復後刪除 room_peer 內對應不到存活連線的列，沒有任何
   * 存活連線時每一列都被刪除。
   */
  private restore(): void {
    this.ctx.storage.sql.exec('DELETE FROM register_nonce WHERE expires_at < ?', this.now());
    const livePeerConnections = this.restoreRoom();
    const sql = this.ctx.storage.sql;
    const stalePeerRows = sql
      .exec<Pick<PeerRow, 'conn_id'>>('SELECT conn_id FROM room_peer')
      .toArray()
      .filter((row) => !livePeerConnections.has(row.conn_id));
    if (stalePeerRows.length > 0)
      this.ctx.storage.transactionSync(() => {
        for (const row of stalePeerRows)
          sql.exec('DELETE FROM room_peer WHERE conn_id = ?', row.conn_id);
      });
  }

  /**
   * 從 WebSocket attachments 與 room_peer 恢復房間狀態，回傳恢復為已註冊成員的連線識別；
   * 沒有任何 attachment 或 attachment 分屬多個 scope 時回傳空集合且不設定房間狀態。
   */
  private restoreRoom(): Set<ConnId> {
    const livePeerConnections = new Set<ConnId>();
    const attachments = new Map<
      ConnId,
      {
        socket: HibernatableWebSocket;
        attachment: SocketAttachment;
      }
    >();
    for (const socket of this.ctx.getWebSockets()) {
      const attachment = parseSocketAttachment(socket.deserializeAttachment());
      if (attachment === null || attachments.has(attachment.connId)) {
        socket.close(CLOSE_POLICY_VIOLATION, ERR_REGISTER_REJECTED);
        continue;
      }
      attachments.set(attachment.connId, { socket, attachment });
    }
    if (attachments.size === 0) return livePeerConnections;

    const scopes = new Set([...attachments.values()].map(({ attachment }) => attachment.scope));
    if (scopes.size !== 1) {
      for (const { socket } of attachments.values())
        socket.close(CLOSE_POLICY_VIOLATION, ERR_REGISTER_REJECTED);
      return livePeerConnections;
    }
    const scope = scopes.values().next().value;
    if (typeof scope !== 'string') return livePeerConnections;

    const peers = new Map<ConnId, PeerEntry>();
    const peerRows = this.ctx.storage.sql
      .exec<PeerRow>(
        'SELECT conn_id, peer_id, registration_order FROM room_peer ORDER BY registration_order',
      )
      .toArray();
    for (const row of peerRows) {
      const live = attachments.get(row.conn_id);
      if (
        live === undefined ||
        live.attachment.scope !== scope ||
        live.attachment.peerId !== row.peer_id
      )
        continue;
      peers.set(row.conn_id, {
        peerId: row.peer_id as PeerId,
        lastSeenAt: live.attachment.lastAliveAt as Timestamp,
      });
      livePeerConnections.add(row.conn_id);
    }

    const pending = new Map<ConnId, Timestamp>();
    for (const [connId, live] of attachments) {
      if (live.attachment.peerId === null)
        pending.set(connId, live.attachment.connectedAt as Timestamp);
      else if (!livePeerConnections.has(connId)) {
        live.socket.close(CLOSE_POLICY_VIOLATION, ERR_REGISTER_REJECTED);
        continue;
      }
      this.sockets.set(connId, live.socket);
    }

    const seenRegisterNonces = this.loadRegisterNonces();
    this.state = { room: scope, peers, pending, seenRegisterNonces, seenSignalNonces: new Map() };
    return livePeerConnections;
  }

  /** 從 register_nonce 資料表載入未到期的 register nonce。 */
  private loadRegisterNonces(): Map<string, Timestamp> {
    const rows = this.ctx.storage.sql
      .exec<NonceRow>('SELECT signer, nonce_hex, timestamp FROM register_nonce')
      .toArray();
    return new Map(
      rows.map((row) => [
        nonceKey(row.signer as PeerId, row.nonce_hex),
        row.timestamp as Timestamp,
      ]),
    );
  }

  /**
   * 先持久化再送 effect；唯一鍵衝突時整筆 transition fail-closed，不會先把訊息轉發。
   * 持久化的內容是新加入的 register nonce 與名冊的增減；signal nonce 只留在記憶體。
   */
  private persistTransition(before: RoomState, after: RoomState): boolean {
    try {
      this.ctx.storage.transactionSync(() => {
        this.persistNewRegisterNonces(before.seenRegisterNonces, after.seenRegisterNonces);
        this.persistPeerChanges(before.peers, after.peers);
      });
      return true;
    } catch {
      return false;
    }
  }

  /** 僅持久化狀態轉移新加入的 register nonce，讓唯一鍵負責重放防護。 */
  private persistNewRegisterNonces(
    before: ReadonlyMap<string, Timestamp>,
    after: ReadonlyMap<string, Timestamp>,
  ): void {
    for (const [key, timestamp] of after) {
      if (before.has(key)) continue;
      const [signer, nonceHex] = splitNonceKey(key);
      this.ctx.storage.sql.exec(
        'INSERT INTO register_nonce (signer, nonce_hex, timestamp, expires_at) VALUES (?, ?, ?, ?)',
        signer,
        nonceHex,
        timestamp,
        timestamp + TIMESTAMP_TOLERANCE_MS,
      );
    }
  }

  /**
   * 把名冊的增減寫入 room_peer：離開的成員刪除一列；同一 PeerId 以新連線取代舊連線時更新該列的
   * conn_id、保留原註冊序；新加入的成員插入一列，registration_order 接在現有最大值之後。
   */
  private persistPeerChanges(
    before: ReadonlyMap<ConnId, PeerEntry>,
    after: ReadonlyMap<ConnId, PeerEntry>,
  ): void {
    const sql = this.ctx.storage.sql;
    const afterConnByPeer = new Map<PeerId, ConnId>();
    for (const [connId, peer] of after) afterConnByPeer.set(peer.peerId, connId);
    const beforePeerIds = new Set<PeerId>();
    for (const [connId, peer] of before) {
      beforePeerIds.add(peer.peerId);
      if (after.has(connId)) continue;
      const replacement = afterConnByPeer.get(peer.peerId);
      if (replacement === undefined) sql.exec('DELETE FROM room_peer WHERE conn_id = ?', connId);
      else sql.exec('UPDATE room_peer SET conn_id = ? WHERE conn_id = ?', replacement, connId);
    }
    for (const [connId, peer] of after) {
      if (before.has(connId) || beforePeerIds.has(peer.peerId)) continue;
      sql.exec(
        `INSERT INTO room_peer (conn_id, peer_id, registration_order)
         SELECT ?, ?, COALESCE(MAX(registration_order), -1) + 1 FROM room_peer`,
        connId,
        peer.peerId,
      );
    }
  }

  /** 將目前 peer 身分投影回所有有效 WebSocket attachments。 */
  private refreshAttachments(): void {
    if (this.state === null) return;
    for (const [connId, socket] of this.sockets) {
      const attachment = parseSocketAttachment(socket.deserializeAttachment());
      if (attachment === null) continue;
      socket.serializeAttachment({
        ...attachment,
        peerId: this.state.peers.get(connId)?.peerId ?? null,
      });
    }
  }

  /** 將核心狀態機產生的傳送或關閉效果交付至對應連線。 */
  private deliver(effects: readonly Effect[]): void {
    for (const effect of effects) {
      const socket = this.sockets.get(effect.conn);
      if (socket === undefined) continue;
      if (effect.kind === 'send') socket.send(JSON.stringify(effect.wire));
      else socket.close(CLOSE_POLICY_VIOLATION, effect.code);
    }
  }

  /** 從執行期與持久狀態移除指定 WebSocket。 */
  private removeSocket(socket: HibernatableWebSocket): void {
    const attachment = parseSocketAttachment(socket.deserializeAttachment());
    if (attachment === null || this.state === null) return;
    this.sockets.delete(attachment.connId);
    const result = step(
      this.state,
      { kind: 'closed', conn: attachment.connId },
      this.now() as Timestamp,
    );
    if (!this.persistTransition(this.state, result.state)) return;
    this.state = result.state;
    this.deliver(result.effects);
    this.scheduleAlarm();
  }

  /**
   * 回傳房間下一次需要 alarm 的時間；沒有房間狀態時為空值。
   *
   * 房間非空時取下列時間中最早的一個：待註冊連線的註冊期限（connectedAt＋REGISTER_DEADLINE_MS＋1）、
   * 已註冊成員的存活期限（lastSeenAt＋PEER_TIMEOUT_MS＋1）、register nonce 到期之後 1 毫秒
   * （expires_at＋1，expires_at＝時戳＋TIMESTAMP_TOLERANCE_MS）。房間清空時取儲存收尾的時間（{@link storageCleanupTime}）。
   */
  private neededAlarmAt(): number | null {
    const state = this.state;
    if (state === null) return null;
    if (isRoomEmpty(state))
      return storageCleanupTime(this.ctx.storage, PERSISTED_NONCE_TABLES, this.now());
    let earliest = Number.POSITIVE_INFINITY;
    for (const connectedAt of state.pending.values())
      earliest = Math.min(earliest, connectedAt + REGISTER_DEADLINE_MS + 1);
    for (const peer of state.peers.values())
      earliest = Math.min(earliest, peer.lastSeenAt + PEER_TIMEOUT_MS + 1);
    for (const timestamp of state.seenRegisterNonces.values())
      earliest = Math.min(earliest, timestamp + TIMESTAMP_TOLERANCE_MS + 1);
    return earliest;
  }

  /**
   * 依 {@link neededAlarmAt} 排程 alarm：本行程已排定一個不晚於所需時間的 alarm 時不呼叫 setAlarm；
   * 其餘情況呼叫 setAlarm 並記住該時間。
   */
  private scheduleAlarm(): void {
    const needed = this.neededAlarmAt();
    if (needed === null) return;
    if (this.alarmAt !== null && this.alarmAt <= needed) return;
    void this.ctx.storage.setAlarm(needed);
    this.alarmAt = needed;
  }
}
