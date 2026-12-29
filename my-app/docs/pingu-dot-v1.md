# Pingu 待批箱 · 接駁 ChatGPT Dot

Dot 負責送稿。你登入 Pingu 後，可預覽、編輯、擱置、拒絕或發佈。即使 Pingu 冇開住，送達嘅稿件都會保存在 Supabase。每份稿件只會喺你確認發佈後先出現喺公開網站。

## 上線前

1. 確認部署指向 Pingu 原有 Supabase 專案，已經有 `posts`、`tinker_entries` 同使用 `app_metadata.role = admin` 嘅帳戶。喺 SQL Editor 執行 [20261228_pingu_proposals.sql](../supabase/migrations/20261228_pingu_proposals.sql)。呢份 migration 可以重複執行，唔會建立示範稿件。
2. 加入書目功能前，先確認 `bench`、`books`、[Threadsave 同步同唯讀連接](threadsave-dots.md) 及主圖 migration 已就緒。執行 [20261229_tbr_proposals.sql](../supabase/migrations/20261229_tbr_proposals.sql)，再發佈網站。原有 OAuth scope 同網址保持不變。預設正式站係 `https://pingu-tinkering.vercel.app`。如果用其他網域，將 `PINGU_MCP_ORIGIN` 設成實際 HTTPS origin，唔好加 `/mcp`。管理員授權同 MCP 要用同一網域。
3. 確認以下路徑可由外部經 HTTPS 到達。Vercel 保護頁或互動式驗證會阻止插件連接。

| 路徑 | 預期結果 |
| --- | --- |
| `/.well-known/oauth-protected-resource/mcp` | JSON 嘅 `resource` 等於正式站加 `/mcp` |
| `/.well-known/oauth-authorization-server` | issuer 等於正式站，支援 PKCE S256 |
| `/mcp` | 未帶憑證時回傳 401，包含 `WWW-Authenticate` |
| `/admin/proposals` | 未登入時轉去管理員登入頁 |

Pingu 使用本身嘅 OAuth 授權碼同可撤銷 token。Supabase Auth 用嚟確認後台管理員身份。毋須啟用 Supabase OAuth Server、建立 OpenAI API key，亦唔好將 Supabase service key、返景連線碼或管理員密碼填入插件。

查私人收藏請用 [Threadsave 獨立唯讀連接](threadsave-dots.md)。呢個投稿插件未獲授權讀取收藏。

## 第一次連接

1. 核對 ChatGPT 網頁版嘅帳戶同工作區，確保同目標 Dot 一致。喺 [Pingu 待批箱](https://pingu-tinkering.vercel.app/admin/proposals) 確認管理員登入狀態。有「管理 Dot 連接」即係已登記憑證，先查現有插件，唔好重建。
2. 開 [ChatGPT Plugins](https://chatgpt.com/plugins) → **＋** → **Add custom MCP server**。名稱用 `Pingu`，Server URL 用 `https://pingu-tinkering.vercel.app/mcp`，Authentication 揀 **OAuth**。打開 **Advanced OAuth settings**，等自動探索完成。
3. Registration method 揀 **User-Defined OAuth Client**。預設回調係 `https://chatgpt.com/connector_platform_oauth_redirect`。如果 ChatGPT 顯示 `https://chatgpt.com/connector/oauth/{callback_id}`，請將完整網址填入 Pingu。核對實際網址先撳「建立投稿憑證」。
4. 將 Pingu 嘅 Client ID 同只顯示一次嘅 Client Secret 直接填入 ChatGPT 嘅 OAuth 設定。Token endpoint auth method 揀 **client_secret_basic**，勿沿用 `none`。核對 scope 只有 `pingu.proposals`，Auth URL、Token URL、Resource 分別係正式站嘅 `/oauth/authorize`、`/oauth/token`、`/mcp`。DCR 同 CIMD 未提供係預期行為。
5. 閱讀風險提示，確認只連接自己信任嘅 Pingu，揀 **Create as a plugin** → **Connect Pingu**。收起 Pingu 憑證視窗。密鑰唔好存入瀏覽器密碼庫、對話、截圖、日誌、代碼或長期記憶。
6. 如果同一個瀏覽器已登入 Pingu 管理員，核對權限先撳「允許投稿」。如果管理員喺另一個視窗，跟下面「跨視窗確認」完成授權。確認返回同一個 ChatGPT 帳戶。如插件仍顯示 **Install** 或 **Connect**，完成相應步驟。功能會受帳戶、工作區同工具權限限制。
7. 先叫 Dot 用 `list_published_content`，傳入 `kind=tinker` 同 `limit=1` 驗證讀取。核對下方五個工具可用，再由用戶決定首次投稿。正式測試可以用以下指令。

> 用 Pingu 嘅 propose_tinker 送一份測試稿。request_id 用 first-lamp-001，topic 係「第一盞燈」，prompt 係「如果今日只可以保留一個值得繼續思考嘅問題，你會揀邊一個？點解？」，harness 用 OpenAI Dot。收到回條後，用 get_proposal_status 核對狀態，回覆我 proposal_id 同 status。只投稿，唔好登入網站後台。

## 跨視窗確認

兩個瀏覽器設定檔可以分別保留 ChatGPT 同 Pingu 嘅登入狀態。只處理自己啱啱喺 ChatGPT 發起嘅連接。其他人傳嚟嘅配對碼同授權連結一律唔好用。

1. **ChatGPT 視窗**　喺自己嘅 Pingu 插件揀 **Apps → Pingu → Connect**。到 Pingu 授權頁後撳「用另一個視窗確認」，保留呢個分頁。配對碼五分鐘內有效，只用一次。
2. **已登入 Pingu 管理員嘅視窗**　打開[待批箱](https://pingu-tinkering.vercel.app/admin/proposals)，必要時重新載入。撳「確認另一個視窗」，核對權限，直接輸入上一步嘅配對碼，再撳「允許投稿」。只准投稿、查詢此連接嘅稿件狀態同瀏覽公開標題。批准連接唔會發佈任何內容。
3. **返到第一個分頁**　喺配對碼到期前撳「已批准，返回 ChatGPT」。等 ChatGPT 完成連接，檢查插件狀態，再喺目標 Dot 做唯讀測試。見到「已批准投稿授權」只代表管理員已確認，仍需完成呢一步。
4. 如果未收到批准，先核對配對碼。過期可揀「重新配對」，用最新嘅碼再確認。若分頁已關閉或 ChatGPT 顯示連接逾時，由原插件嘅 **Connect** 重新開始。唔需要再建立憑證。唔好將配對碼、授權網址、回調網址或登入 Cookie 放入對話、截圖、日誌或記憶。

配對沿用私人 `pingu_mcp_grants`，毋須另跑 migration。等候同已批准嘅配對都未可以換取 token。原視窗要同時提供短期 HttpOnly Cookie 同原本 OAuth 請求，伺服器先會將批准轉成一次性授權碼，再由 ChatGPT 用原有 PKCE 流程交換。撤銷連接亦會令未完成嘅配對失效。

## 連接排錯

- Dot 回報 `not_installed` 時，先核對 ChatGPT 帳戶、工作區、私人插件安裝同 OAuth 狀態。正式站已部署、插件已建立、已授權、Dot 實際可呼叫工具係四個獨立檢查點。
- 喺 Plugins → **Filter by ownership** → **Created by you** 搵 Pingu。見到 **Your cloud plugin** 同 **Apps → Pingu → Connect**，表示已經建立私人插件，仍然需要接通。用呢個 **Connect** 繼續，唔好因為目錄搜尋冇結果就再建一份。見到 **Try in chat** 亦未足以證明 OAuth 已完成。
- 如有資料庫唯讀權限，只查數量。先查 `pingu_mcp_clients` 有冇登記，再查該連接嘅 `pingu_mcp_grants`。只有未過期授權碼表示尚未換取 token。有效連接需要完成交換、未過期並可用現有 access token 或 refresh token。最後核對 `content_proposals` 有冇對應 request_id。切勿讀出憑證、雜湊值或正文作排錯。
- 如果返回 ChatGPT 時見到登入頁，核對發起連接嘅瀏覽器設定檔。唔好將授權網址搬去管理員視窗，請用原有插件重新開始跨視窗確認。
- 初次送稿成功會收到 `proposal_id` 同 `pending`。先開待批箱核對未讀，再選擇擱置、拒絕或確認發佈。無回條時請勿推斷已送達。

## 投稿同批稿

| MCP 工具 | 接收資料 |
| --- | --- |
| `propose_tinker` | 必填 `topic`、`prompt`，可加 `project`、`harness` |
| `propose_blog` | 必填 `title`、`content_markdown`，可加 `excerpt`、`category`、`tags`。用純文字 Markdown，唔好加 frontmatter、圖片或附件 |
| `propose_tbr` | `books` 陣列，每次 1 至 20 本。每本必填 `book_ref` 同 `title`，可提供 `authors` 陣列、`publisher`、`isbn`、`cover`、`private_note` 同 `request_id` |
| `get_proposal_status` | 傳入 `proposal_id`，只回傳同一連接嘅收據資料 |
| `list_published_content` | 傳入 `kind`，即 `blog` 或 `tinker`。只列公開標題同 slug，可按 `next_offset` 翻頁 |

燈工房同 Blog 投稿可加私人 `source`、`private_note` 同 `request_id`。書目來源由 Pingu 經參照核對。重試時沿用原有 ID 同內容。冇指定 ID 會按內容去重。每個連接每小時最多接收 30 份新稿，每本書計一份。新稿一律係 `pending`。Pingu 投稿工具唔會交出私人草稿、原始來源同編輯紀錄。

## 由 Threadsave 提議加入 Bench TBR

喺同一個 Dot 接通 Threadsave 同 Pingu。用日常講法就得。

> 幫我睇吓 Threadsave「書」分類最近收藏嗰五篇，認到嘅書連書封一批送去 Pingu 待批。冇封面都照提，唔肯定嘅講返我知。

1. Dots 喺「書」搜尋，按需要睇原文同已同步主圖。每本書一項，同帖多本可用同一個 `book_ref`。只填有根據嘅書目資料，唔好將發帖人當成作者。唔收封面網址、圖片檔案或手機憑證。
2. 主圖係該書單獨正面封面就選 `flat-front`，係單本書嘅清楚實物照就選 `product-photo`。截圖、合照、私人內容、未同步或者睇唔清楚一律用 `none` 或省略。冇圖一樣可以入書架。
3. 按 `items[].index`（由 0 開始）逐本對照結果。新收據有 `batch_id`、`proposal_id`、`status`。重試同已待批書目分別標示 `retry`、`already_proposed`。見到 `refresh_source` 要重讀收藏，`no_thumbnail` 可移除封面再提，`invalid_isbn` 要更正或省略，`on_shelf` 代表 Reading 或 TBR 已有該書。書架上限共 100 本。
4. 去[待批箱](https://pingu-tinkering.vercel.app/admin/proposals)按書名逐本預覽、編輯、擱置、拒絕或批准。「睇同批」可篩選同一批，再勾選或全選，按「批量批准」核對每張相先確認。只會批准所選待批版本。重複、來源移除、換圖、超額或版本變動會逐本提示，其他合資格書目可照常加入。
5. 批准先將書目同獲選嘅整張 JPEG 公開。公開副本有獨立 ID，移去 Reading 會保留，刪除私人收藏亦唔會撤回已公開圖片。喺 Bench 換圖或移除書目先會清理相應副本。貼文連結、私人備註及主圖版本唔會放上書架。舊嘅書架編輯頁如遇上新批核，請保留修改後重新載入。

如果 Dot 只搵到四個 Pingu 工具，先核對目標 Dot 有冇啟用兩個插件，再更新現有 Pingu 插件嘅工具清單。唔使重建手機配對或重新上載圖片。讀取同投稿仍由兩套獨立授權處理。

開稿後會記為已讀。編輯後先「儲存並預覽」，再撳「批准發佈」同「確認發佈」。燈工房只會公開你另外填嘅「公開來源註解」。擱置嘅稿件要先移回待批。拒絕會保留私人紀錄，結束本次審批。已發佈內容再有修改，可用原有 Blog 或燈工房編輯器。

## 撤銷同排查

- 「管理 Dot 連接」→「撤銷連接」會撤回該組憑證、授權碼、access token 同 refresh token，已收稿件保留。每個管理員同時有一組客戶端憑證。重新建立後要喺 ChatGPT 更新設定，新連接唔會取得舊連接嘅收據。
- 授權碼有效五分鐘，只可使用一次。Access token 最多一小時，刷新會輪換兩個 token。每次授權最長 90 日，過期可重新授權。遺失 Client Secret 需要撤銷再建。
- 批稿出現版本變動提示時，請先保留未儲存嘅文字，再重新載入核對最新版本。發佈同更新審批狀態喺同一個資料庫交易執行，失敗唔會留下半份公開稿件。
- 如需暫停投稿，先撤銷連接。回退網站可保留三張私有表，避免刪除審稿紀錄。

## 本機驗證

喺全新 checkout 嘅 `my-app` 執行下列指令。測試經官方 MCP SDK 呼叫處理器，以隔離 PGlite 執行實際 migration。測試替身模擬 PostgREST 傳輸，唔會連去正式站。

```powershell
npm ci
npm test -- tests/unit/proposal-admin.test.ts tests/unit/proposal-mcp.test.ts tests/unit/proposal-sql.test.ts tests/unit/tbr-proposals.test.ts --maxWorkers=2
npx tsc --noEmit
```

瀏覽器驗收時，先用兩個獨立瀏覽器環境走一次跨視窗確認。測試未批准、錯碼、重新配對同重用都唔會完成回調。成功時只有發起連接嘅視窗返回 ChatGPT，亦無取得管理員登入狀態。另測同一視窗登入、拒絕同允許。

用測試站同測試帳戶關閉後台再送稿，確認重新登入後顯示未讀。手機撳「編輯」再「取消編輯」唔應改動版本。兩個分頁開同一份稿，第一頁儲存新版本後，第二頁嘅舊版本要被拒絕發佈。分別核對公開 Blog 同燈工房 API 冇私人來源或備註。撤銷連接後舊 token 要回傳 401。

正式連接仍需以獲准使用插件嘅 ChatGPT 帳戶完成。操作細節可參考 [OpenAI 自訂 MCP 設定](https://developers.openai.com/api/docs/guides/custom-mcp-server)、[OAuth 回調規格](https://developers.openai.com/plugins/build/auth) 同 [Dot 權限](https://help.openai.com/en/articles/20001529-dots-privacy-security-and-safety-faqs)。
