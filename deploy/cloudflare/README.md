# Cloudflare Workers 公版部署範本

本目錄是 `open-4wd-signaling` 的可重現部署範例，不代表任何線上服務。

本 repo 提供可重用的 signaling 實作、部署範例與驗證，但不保存營運者 secrets，也不代表任何線上部署。每個營運者 fork 自行決定 endpoint、網域與可用性政策，並由該 fork 的 Actions secrets／variables 注入正式 binding。

## 公版責任

- 同時提供 Cloudflare Worker 與 Node adapter。
- 以 SQLite-backed Durable Objects 保存短期限流、成員順序及 register／TURN nonce；房間的 signal
  nonce 只保存在房間物件的記憶體，喚醒後的新行程以空表開始。房間物件的成員名冊每位成員一列，
  加入時插入、離開時刪除，註冊順序接在現有最大值之後；喚醒或重啟後第一次使用儲存時刪除對應不到
  存活連線的列。房間有連線時，alarm 排在下列各期限之後 1 毫秒中最早的一個：待註冊連線的註冊期限、已註冊成員最後活動之後的存活期限、register nonce
  到期；本行程已排定不晚於該時間的 alarm 時不重設。房間物件在最後一條連線關閉或被回收後排收尾
  alarm；`ADMISSION` 物件在每個行程第一次處理消耗請求後、`TOKEN_ISSUERS` 物件在每個行程第一次
  完成 nonce 與限流交易後排收尾 alarm。收尾 alarm 的時間為最晚到期的 nonce 或 bucket 到期之後
  1 毫秒與當下兩者取較晚，沒有紀錄時為當下（房間物件已排定不晚於該時間的 alarm 時沿用既有
  alarm）；屆時還有未到期紀錄就重排，沒有時清空整個物件儲存（房間物件另須沒有連線）。
- CI 執行測試、`wrangler types --check` 與 `wrangler deploy --dry-run`。
- 不保存 Cloudflare 帳號、route、custom domain、TURN secret 或任何營運者憑證。
- 隨 repo 提供 dispatch-only、`DEPLOY_ENABLED` opt-in 的 fork 部署 workflow；公版未啟用，
  不會自行部署線上服務。

## 營運者責任

營運者可 fork、使用 template，或在任意可重現的部署環境引用固定 commit／tag。
下列資料只屬於該營運者，不進入公版：

- Cloudflare Account ID 與最小權限 API Token；
- custom domain 與 route；
- `INTERNAL_HMAC_SECRET`；
- 選配的 `TURN_SHARED_SECRET`、`TURN_URLS`；
- `ADMISSION_LIMIT_PER_MIN`、`TURN_RATE_LIMIT_PER_MIN`、`PRESENCE_RATE_LIMIT_PER_MIN` 等正式限流值；
- GitHub Environment 或其他發布系統的人工核准與保護規則。

公版 `wrangler.jsonc` 不寫入 account、route、custom domain 或 zone 綁定。

一般正式流程為：fork → 在 Actions secrets 設 `CLOUDFLARE_API_TOKEN`、
`CLOUDFLARE_ACCOUNT_ID`、`INTERNAL_HMAC_SECRET` → 在 Actions variables 設
`DEPLOY_ENABLED=true` → 手動執行 Deploy operator fork。流程會 frozen install →
測試／型別檢查 → Wrangler dry-run → secret binding 注入 → `wrangler deploy`。
TURN 選配值必須成對設定：secret `TURN_SHARED_SECRET` 與 variable `TURN_URLS`；workflow
會把兩者注入 Worker binding，避免只存在 runner shell。預設使用 workers.dev；自訂網域在
Cloudflare Dashboard 設定，無需修改 `wrangler.jsonc`。

## 在線查詢 `POST /presence`

Worker 入口邊讀邊累計本文位元組數，超過 4,096 bytes 即停止讀取並回 413；再檢查格式（1–16 筆
`{room, peerId}`、scope 為 canonical）後，以 `presence:` 前綴的 IP 限流 bucket 經 `ADMISSION`
物件計數，額度為 `PRESENCE_RATE_LIMIT_PER_MIN`（每分鐘，預設 30），與 `/ws` 的
`ADMISSION_LIMIT_PER_MIN` 分開。通過後以 `INTERNAL_HMAC_SECRET` 簽發的內部 token 同時詢問各筆
查詢對應的 `ROOMS` 物件；房間物件只讀
記憶體內的成員名冊，回答該 PeerId 是否已註冊，作答時不執行 SQL、不接受連線、不排程 alarm、不廣播。
喚醒時沒有連線的房間物件到第一次接受連線或 alarm 才建立資料表；喚醒時已有連線的房間物件照常從
SQLite 恢復名冊。所有房間都回答時回
`200 {"present":[...]}`；任一房間物件無法回應時整批回 `503 presence-unavailable`，限流物件無法
回應時回 `503 admission-unavailable`。

### 瀏覽器跨來源呼叫

`/presence` 與 `/turn-token` 的 `OPTIONS` 預檢由 Worker 入口直接回 `204`（`Access-Control-Allow-Methods:
POST, OPTIONS`、`Access-Control-Allow-Headers: content-type`、`Access-Control-Max-Age: 7200`），不經
`ADMISSION` 計數、不呼叫任何 Durable Object；TURN 未設定時預檢同樣回 `204`，之後的 `POST` 回 `404`。
這兩個路徑的所有回應（含 4xx／5xx、限流與 `TOKEN_ISSUERS` 物件回傳的回應）都帶
`Access-Control-Allow-Origin: *`，不帶 `Access-Control-Allow-Credentials`。`/turn-token` 的請求本文同樣
邊讀邊累計，超過 4,096 bytes 即停止讀取並回 413。`/ws` 與其他路徑沒有 CORS 標頭。

## 社群自架

社群可 fork 公版並選擇：

- 免費額度內的 Cloudflare Workers＋SQLite-backed Durable Objects；或
- `adapters/node` 的 Node WebSocket 服務。

Cloudflare 部署者須自行建立私有 secret 與 route。請勿把 `.dev.vars`、API Token、
TURN secret 或真實網域設定提交到公版。

## 本機驗證

```text
pnpm install --frozen-lockfile
pnpm worker:types:check
pnpm test
pnpm e2e
pnpm worker:dry-run
```

`worker:dry-run` 只打包並驗證，不會連線部署 Cloudflare。
