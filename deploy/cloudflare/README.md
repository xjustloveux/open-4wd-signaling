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

## 平台用量試算

本節依 Cloudflare 的計費口徑，從本 repo 的資料表與流程推算用量；各項額度與單價以 Cloudflare 定價頁
為準，實際用量以帳號儀表板為準。

### 計數方式

- SQLite 列寫入：`INSERT`／`UPDATE`／`DELETE` 影響的每一列計 1 列，該列在每個索引的更新各再計 1 列；
  每次 `setAlarm` 計 1 列。下表把主鍵與 `UNIQUE` 產生的索引都計入。
- 本節的次數以物件常駐記憶體計；物件自休眠喚醒或自記憶體移出後再次處理請求時，另多 1 次
  `setAlarm`。
- Durable Object 請求：每次 `fetch`、每次 alarm 觸發各計 1 次；收到的 WebSocket 訊息每 20 則計 1 次，
  送出的訊息不計。
- Worker 請求：每個 `/ws` 升級、`/turn-token`、`/presence` 的 HTTP 請求各計 1 次。

| 資料表           | 索引數 | 新增一列 | 刪除一列 | 更新一列 |
| ---------------- | ------ | -------- | -------- | -------- |
| `rate_bucket`    | 2      | 3        | 3        | 2        |
| `register_nonce` | 2      | 3        | 3        | —        |
| `turn_nonce`     | 2      | 3        | 3        | —        |
| `room_peer`      | 3      | 4        | 4        | 2        |

### 每個動作的用量

| 動作                                                                         | 列寫入                | Durable Object 請求    | Worker 請求 |
| ---------------------------------------------------------------------------- | --------------------- | ---------------------- | ----------- |
| 一個 IP 在一個限流視窗內第一次通過 `ADMISSION`（新增、收尾 alarm、到期刪除） | 7                     | 2                      | —           |
| 同一視窗內每多通過一次                                                       | 2                     | 1                      | —           |
| 一位成員加入並離開房間（register nonce 與名冊各新增、刪除一列）              | 14                    | 1，另加收到訊息數 ÷ 20 | 1           |
| 房間物件每呼叫一次 `setAlarm`、每觸發一次 alarm                              | 各 1（僅 `setAlarm`） | 1（僅 alarm 觸發）     | —           |
| 簽發一次 TURN 憑證（`turn:` IP bucket、兩個限流 bucket、nonce、收尾 alarm）  | 26                    | 4                      | 1           |
| 一次 `/presence`（N 筆查詢）                                                 | 同 `ADMISSION`        | `ADMISSION` 之外加 N   | 1           |

房間有成員時，alarm 的間隔上限為 `PEER_TIMEOUT_MS`（90 秒）。成員連線後的註冊期限（10 秒）與
register nonce 到期（時戳之後 30 秒）各讓一次 alarm 提前：單獨一次加入多 3 次 `setAlarm` 與 2 次
alarm 觸發，多人在 10 秒內接連加入時註冊期限的 alarm 合併為一次。最後一位成員離開時有 1 次
`setAlarm` 與 1 次 alarm 觸發作為收尾。

### 範例：8 人房間、存續 30 分鐘

假設 8 位成員各自來自不同 IP、每隔 1 秒加入一位、各加入一次，每位成員送出約 80 則協商訊息：

| 項目                                        | 列寫入 | Durable Object 請求 |
| ------------------------------------------- | ------ | ------------------- |
| `ADMISSION`（8 個 IP）                      | 56     | 16                  |
| 成員加入與離開（8 位）                      | 112    | 8                   |
| 註冊期限與 8 個 register nonce 到期的 alarm | 10     | 9                   |
| 之後每 90 秒一次的 alarm（19 次）與收尾     | 20     | 20                  |
| 收到的 WebSocket 訊息（約 640 則）          | —      | 32                  |
| 合計                                        | 198    | 85                  |

每位成員另簽發一次 TURN 憑證時，合計為 406 列寫入、117 次 Durable Object 請求；Worker 請求為 8 次
（含 TURN 為 16 次）。

### 免費方案

免費方案每日額度：Worker 請求 100,000 次、Durable Object 請求 100,000 次、SQLite 列寫入
100,000 列、列讀取 5,000,000 列、運算時長 13,000 GB-s、儲存 5 GB，於 00:00 UTC 重置。以上述範例
換算，列寫入是最先用完的一項：每日約可容納 500 場（含 TURN 憑證約 240 場）。

任一項當日額度用完後，新的 `/ws`、`/turn-token`、`/presence` 請求得到 HTTP 錯誤回應，到額度重置
為止；已建立的 WebRTC 連線不經本服務傳輸資料。

### 付費方案

Workers Paid 每月含 Durable Object 請求 1,000,000 次（超出部分每百萬次 0.15 美元）、SQLite 列寫入
50,000,000 列（每百萬列 1.00 美元）、運算時長 400,000 GB-s（每百萬 GB-s 12.50 美元）。以上述含 TURN
憑證的範例、每日 10,000 場、每月以 30 天計算，每月約 1.22 億列寫入與 3,510 萬次 Durable Object
請求，超出含量的部分約為列寫入 72 美元、請求 5 美元，另計方案月費與運算時長。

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
