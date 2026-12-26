# open-4wd-signaling

[![CI](https://github.com/xjustloveux/open-4wd-signaling/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/xjustloveux/open-4wd-signaling/actions/workflows/ci.yml)

Open4WD 的 WebRTC signaling 公版實作，交換 SDP 與 ICE candidate 以協助瀏覽器建立 P2P
連線；連線建立後即退出資料路徑，不參與遊戲資料傳輸。

> 本專案仍在開發中；Open4WD 主遊戲尚未正式公開。本 repo 先提供可審查、可自行部署的
> 服務模板，不代表官方營運中的節點。

本 repo 不保存營運者 secrets，也不代表任何部署。營運者 fork 可手動 opt in 部署 workflow。

## 快速開始

前置需求：Node.js 24 與 pnpm 11。

```sh
pnpm install --frozen-lockfile
pnpm start
```

Node adapter 預設監聽 8080，端點為 `/ws?room=<canonical scope>`；scope 只接受
`room:<小寫 UUID v4>` 或 `match:<64 字元小寫 hex digest>`。

`POST /presence` 查詢各 scope 是否有指定 PeerId 已註冊在線，不建立連線、不改變房間狀態：

- 請求：`{"queries":[{"room":"<canonical scope>","peerId":"<PeerId>"}]}`，1–16 筆、本文最多
  4,096 bytes；欄位只接受這兩個。
- 回應：`200 {"present":[true,false]}`，與 `queries` 同序；只回答被問到的 PeerId 是否在線。
- 限流：每個 IP 每分鐘 `PRESENCE_RATE_LIMIT_PER_MIN` 次（預設 30），與 `/ws` 的連線額度分開計算；
  格式錯誤的請求不計入。
- 失敗：`400 invalid-request`（格式不符）、`413 body-too-large`、`429 rate-limited`。Worker 另有
  `403 client-ip-unavailable`（取不到用戶端 IP）、`503 not-configured`（未設定 `INTERNAL_HMAC_SECRET`）、
  `503 admission-unavailable`（限流物件無法回應）與 `503 presence-unavailable`（任一房間物件無法回應）。

瀏覽器跨來源呼叫：`/presence` 與選配的 `/turn-token` 回應 `OPTIONS` 預檢（`204`，
`Access-Control-Allow-Methods: POST, OPTIONS`、`Access-Control-Allow-Headers: content-type`、
`Access-Control-Max-Age: 7200`），預檢不計入限流、不呼叫任何內部物件；這兩個路徑的所有回應（含錯誤與
限流）都帶 `Access-Control-Allow-Origin: *`，不帶 `Access-Control-Allow-Credentials`。`/ws` 與其他路徑
沒有 CORS 標頭。

Cloudflare Worker 本機驗證：

```sh
pnpm worker:types:check
pnpm e2e
pnpm worker:dry-run
```

Worker 使用 SQLite-backed Durable Objects 保存短期成員順序、限流與 register／TURN nonce，不保存
SDP／ICE 與房間頻道紀錄；signal nonce 只保存在房間物件的記憶體。房間物件在喚醒或重啟後第一次使用
儲存時刪除對應不到存活連線的成員列。房間物件在沒有連線且所有 register
nonce 到期後、准入限流與 TURN 憑證簽發物件在最晚的 bucket 或 nonce 到期後清空整個物件儲存。
完整 Cloudflare 操作與營運者責任見
[deploy/cloudflare/README.md](deploy/cloudflare/README.md)。

## 規格與架構

平台無關核心位於 `core/`，Node／Cloudflare 傳輸適配器位於 `adapters/`。兩者共用
canonical scope、register proof、signed `signal-v1` 與 TURN token 協定。

`signal-v1` 承載 WebRTC 握手（SDP／ICE）與房間頻道紀錄（`room-record`）。房間頻道紀錄在
紀錄的簽署者等於封套的簽署者、紀錄的房號等於 scope 的房號、序列化後不超過協定上限
（`ROOM_RECORD_MAX_BYTES`）時轉發；紀錄本身的簽章與時效由收件的客戶端驗證。每條已註冊
連線的訊息額度（每分鐘 1,200 則）兩者共用。

規範常數本機比對：

```sh
pnpm check:constants
```

此命令依 Specs `scripts/parameter-authorities.json` 發現程式參數 authority，並比對
`程式參數/network.md` §9 與 `core/constants.ts` 的 5 項 signaling default；authority
檔案總數不是契約。預設讀取 sibling `../open-4wd-specs`，非 sibling workspace 可設定
`O4_SPECS_DIR`。一般測試不依賴 Specs。

`core/protocol/vendor/` 由主專案同步並以 manifest/hash 驗證；不要手改。先以
`pnpm check:vendor:local` 驗本機 closure，完整 release gate 才使用 `pnpm check:vendor`。

## 部署入口

根 README 不複製完整 secrets、env 與 Cloudflare runbook：

- Cloudflare Worker：[就地操作手冊](deploy/cloudflare/README.md)
- Node Docker：[docker-compose.yml](deploy/docker/docker-compose.yml)
- Signaling＋TURN 單機：[docker-compose.all-in-one.yml](deploy/docker/docker-compose.all-in-one.yml)
- TURN 節點：[open-4wd-turn](https://github.com/xjustloveux/open-4wd-turn)
- 跨 repo 規格：[open-4wd-specs 部署資訊](https://github.com/xjustloveux/open-4wd-specs/tree/master/%E9%83%A8%E7%BD%B2%E8%B3%87%E8%A8%8A)

部署後以 `pnpm exec tsx scripts/smoke.ts wss://你的網域` 驗證。任何 Cloudflare account、
route、custom domain、API Token、`INTERNAL_HMAC_SECRET` 或 TURN secret 只屬營運者環境。

## 驗證

```sh
pnpm format:check
pnpm lint
pnpm check:types
pnpm test
pnpm test:scripts
pnpm e2e
pnpm check:vendor:local
pnpm check:comments:self-test
pnpm check:comments
```

## Open4WD 生態

- [主遊戲](https://github.com/xjustloveux/open-4wd)
- [規格](https://github.com/xjustloveux/open-4wd-specs)
- [Pinning Template](https://github.com/xjustloveux/open-4wd-pinning)
- [TURN Template](https://github.com/xjustloveux/open-4wd-turn)

## 貢獻、安全與授權

一般貢獻請使用 GitHub Issue／Pull Request；安全弱點請依
[Open4WD Security Reporting](https://github.com/xjustloveux/open-4wd-specs/blob/master/%E8%B3%87%E5%AE%89%E8%A6%8F%E7%AF%84.md#101-reporting)
私下回報，不要公開揭露細節。

[MIT](LICENSE)
