# Pingu 待批箱 · 接駁 ChatGPT Dot

Dot 負責送稿。你登入 Pingu 後，可預覽、編輯、擱置、拒絕或發佈。即使 Pingu 冇開住，送達嘅稿件都會保存在 Supabase。每份稿件只會喺你確認發佈後先出現喺公開網站。

## 上線前

1. 確認部署指向 Pingu 原有 Supabase 專案，已經有 `posts`、`tinker_entries` 同使用 `app_metadata.role = admin` 嘅帳戶。喺 SQL Editor 執行 [20261228_pingu_proposals.sql](../supabase/migrations/20261228_pingu_proposals.sql)。呢份 migration 可以重複執行，唔會建立示範稿件。
2. 用原有 Next.js 部署方式發佈。預設正式站係 `https://pingu-tinkering.vercel.app`。如果用其他網域，將 `PINGU_MCP_ORIGIN` 設成實際 HTTPS origin，唔好加 `/mcp`。管理員授權同 MCP 要用同一網域。
3. 確認以下路徑可由外部經 HTTPS 到達。Vercel 保護頁或互動式驗證會阻止插件連接。

| 路徑 | 預期結果 |
| --- | --- |
| `/.well-known/oauth-protected-resource/mcp` | JSON 嘅 `resource` 等於正式站加 `/mcp` |
| `/.well-known/oauth-authorization-server` | issuer 等於正式站，支援 PKCE S256 |
| `/mcp` | 未帶憑證時回傳 401，包含 `WWW-Authenticate` |
| `/admin/proposals` | 未登入時轉去管理員登入頁 |

Pingu 使用本身嘅 OAuth 授權碼同可撤銷 token。Supabase Auth 用嚟確認後台管理員身份。毋須啟用 Supabase OAuth Server、建立 OpenAI API key，亦唔好將 Supabase service key、返景連線碼或管理員密碼填入插件。

## 第一次連接

1. 登入 Pingu，開「待批箱」→「連接 Dot」。
2. 喺 ChatGPT 網頁版開 Plugins → Add custom MCP server，填入 Pingu 顯示嘅 MCP Server URL，選 OAuth 同預先註冊嘅 Client ID / Secret。功能會受帳戶同工作區權限限制。
3. 核對回調網址。預設使用 `https://chatgpt.com/connector_platform_oauth_redirect`。如果 ChatGPT 為呢個連接指定 `https://chatgpt.com/connector/oauth/{callback_id}`，請喺 Pingu 貼上完整網址。系統只會接受指定嘅 ChatGPT 回調格式。
4. 撳「建立投稿憑證」，將 Client ID 同只顯示一次嘅 Client Secret 直接貼入 ChatGPT 嘅 OAuth 設定。切勿放入對話、代碼或截圖。完成後關閉 Pingu 對話框。
5. 喺 ChatGPT 建立並連接插件，再喺 Pingu 登入同確認「允許投稿」。呢步只授權使用下面四個工具。Dot 執行寫入時仍可能按工作區設定要求批准。
6. 接駁後可以叫 Dot 做以下測試。完成後可喺待批箱拒絕測試稿。

> 用 Pingu 嘅 propose_tinker 送一份測試稿。主題係「連接測試」，提示詞係「當初想解決嘅問題係咩？」。收到回條後，用 get_proposal_status 核對狀態，回覆我稿件 ID 同狀態。

## 投稿同批稿

| MCP 工具 | 接收資料 |
| --- | --- |
| `propose_tinker` | 必填 `topic`、`prompt`，可加 `project`、`harness` |
| `propose_blog` | 必填 `title`、`content_markdown`，可加 `excerpt`、`category`、`tags`。用純文字 Markdown，唔好加 frontmatter、圖片或附件 |
| `get_proposal_status` | 傳入 `proposal_id`，只回傳同一連接嘅收據資料 |
| `list_published_content` | 傳入 `kind`，即 `blog` 或 `tinker`。只列公開標題同 slug，可按 `next_offset` 翻頁 |

兩種投稿都可加私人 `source`、`private_note` 同 `request_id`。重試時沿用原有 ID 同內容。冇指定 ID 會按內容去重。每個連接每小時最多接收 30 份新稿。新稿一律係 `pending`。Dot 無法取得私人草稿、原始來源同編輯紀錄。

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
npm test -- tests/unit/proposal-admin.test.ts tests/unit/proposal-mcp.test.ts tests/unit/proposal-sql.test.ts --maxWorkers=2
npx tsc --noEmit
```

瀏覽器驗收時，用測試站同測試帳戶關閉後台再送稿，確認重新登入後顯示未讀。手機撳「編輯」再「取消編輯」唔應改動版本。兩個分頁開同一份稿，第一頁儲存新版本後，第二頁嘅舊版本要被拒絕發佈。分別核對公開 Blog 同燈工房 API 冇私人來源或備註。撤銷連接後舊 token 要回傳 401。

正式連接仍需以獲准使用插件嘅 ChatGPT 帳戶完成。操作細節可參考 [OpenAI 自訂 MCP 設定](https://developers.openai.com/api/docs/guides/custom-mcp-server)、[OAuth 回調規格](https://developers.openai.com/plugins/build/auth) 同 [Dot 權限](https://help.openai.com/en/articles/20001529-dots-privacy-security-and-safety-faqs)。
