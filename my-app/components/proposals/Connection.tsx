"use client"

import { useRef, useState, useTransition } from "react"
import { approvePairAction, connectAction, disconnectAction } from "@/app/admin/proposals/actions"
import type { ClientInfo } from "@/lib/proposals/oauth"
import styles from "./Inbox.module.css"

function CopyValue({ label, value }: { label: string; value: string }) {
  const [feedback, setFeedback] = useState("")
  async function copy() {
    try {
      await navigator.clipboard.writeText(value)
      setFeedback("已複製")
    } catch {
      setFeedback("請選取複製")
    }
  }
  return (
    <div className={styles.copyRow}>
      <label>
        {label}
        <input aria-label={label} value={value} readOnly onFocus={(e) => e.target.select()} />
      </label>
      <button className={styles.button} onClick={copy} aria-live="polite">{feedback || "複製"}</button>
    </div>
  )
}

function ApprovePair({ id, library }: { id: string; library: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [approved, setApproved] = useState(false)
  const [error, setError] = useState("")
  const [pending, start] = useTransition()

  function approve(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    const code = String(new FormData(form).get("pairCode") ?? "")
    setError("")
    start(async () => {
      try {
        if (await approvePairAction(id, code, library)) {
          form.reset()
          setApproved(true)
        } else {
          setError("配對碼無效、已用過或已過期。請核對原視窗，或喺嗰邊重新配對。")
        }
      } catch {
        setError("連線中斷，請返回原視窗確認配對狀態。")
      }
    })
  }

  return <>
    <button className={styles.button} onClick={() => dialog.current?.showModal()}>確認另一個視窗</button>
    <dialog ref={dialog} className={styles.dialog} aria-labelledby="approve-pair-heading"
      onCancel={(e) => { if (pending) e.preventDefault() }}
      onClose={() => { dialog.current?.querySelector("form")?.reset(); setApproved(false); setError("") }}>
      <p className={styles.kicker}>ChatGPT · {library ? "Threadsave" : "Pingu"}</p>
      <h2 id="approve-pair-heading">{approved ? (library ? "已批准唯讀查詢" : "已批准投稿授權") : "允許另一個視窗連接？"}</h2>
      {approved ? <>
        <p role="status">請返回原本發起連接嘅分頁，喺配對碼到期前按「已批准，返回 ChatGPT」。</p>
        <div className={styles.controls}>
          <button className={styles.primary} onClick={() => dialog.current?.close()}>關閉</button>
        </div>
      </> : <form onSubmit={approve}>
        <p><strong>只輸入你親自喺 ChatGPT 連接 {library ? "Threadsave" : "Pingu"} 時見到嘅配對碼。唔好用其他人傳畀你嘅碼。</strong></p>
        <p>{library
          ? "ChatGPT 同 Dots 可以搜尋分類、閱讀收藏貼文同已保存回覆。問到主圖時，Pingu 會優先提供手機已同步嘅縮圖。未同步或查閱其他圖片時，先會向 Instagram 或 Facebook 圖片原站取圖。私人筆記、回收筒、簽名網址同手機配對碼會保密。呢個連接無權修改收藏。"
          : "ChatGPT 同 Dots 可以提交燈工房、Blog 同 Bench TBR 提案，查詢呢個連接嘅回條同瀏覽公開標題。連埋 Threadsave 就可以由「書」分類批量送書同封面入待批箱。公開前要經你批准。"}</p>
        <label className={styles.field}>
          配對碼
          <input required name="pairCode" maxLength={32} autoComplete="off" spellCheck={false} readOnly={pending} />
        </label>
        {error && <p className={styles.error} role="alert">{error}</p>}
        <div className={styles.controls}>
          <button type="button" className={styles.button} disabled={pending} onClick={() => dialog.current?.close()}>取消</button>
          <button className={styles.primary} disabled={pending}>{library ? "允許唯讀查詢" : "允許投稿"}</button>
        </div>
      </form>}
    </dialog>
  </>
}

export default function Connection({ client, endpoint, redirectUri, library = false }: {
  client: ClientInfo | null; endpoint: string; redirectUri: string; library?: boolean
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [redirect, setRedirect] = useState(redirectUri)
  const [created, setCreated] = useState<{ id: string; secret: string } | null>(null)
  const [error, setError] = useState("")
  const [confirm, setConfirm] = useState(false)
  const [pending, start] = useTransition()
  const id = created?.id ?? client?.id

  function changeConnection() {
    setError("")
    start(async () => {
      try {
        if (!id) {
          const result = await connectAction(redirect, library)
          if (result.ok) setCreated(result)
          else setError(result.error)
        } else {
          const result = await disconnectAction(id, library)
          if (result.ok) {
            setCreated(null)
            setConfirm(false)
            setRedirect(redirectUri)
          } else setError(result.error)
        }
      } catch {
        setError("連線中斷，請重新載入確認狀態。")
      }
    })
  }
  return (
    <>
      <div className={styles.connectionButtons}>
        {client && !created && <ApprovePair id={client.id} library={library} />}
        <button className={styles.button} onClick={() => dialog.current?.showModal()}>
          {library ? (id ? "管理唯讀連接" : "連接 Threadsave") : (id ? "管理 Dot 連接" : "連接 Dot")}
        </button>
      </div>
      <dialog ref={dialog} className={styles.dialog} aria-labelledby="connection-heading"
        onCancel={(e) => { if (pending) e.preventDefault() }}
        onClose={() => { setCreated(null); setConfirm(false); setError("") }}>
        <p className={styles.kicker}>ChatGPT · OAuth</p>
        <h2 id="connection-heading">{library ? "Threadsave 唯讀連接" : "連接 Dot"}</h2>
        <p>喺 ChatGPT 嘅 Plugins 選「Add custom MCP server」，填入以下網址，揀 OAuth 同預先註冊嘅 Client ID 同 Secret。</p>
        <CopyValue label="MCP Server URL" value={endpoint} />
        {!id && <label className={styles.field}>
          ChatGPT 回調網址
          <input value={redirect} onChange={(e) => setRedirect(e.target.value)} />
          <small>一般可沿用預設值。如果 ChatGPT 顯示專屬回調網址，請完整貼上。</small>
        </label>}
        {id && <CopyValue label="Client ID" value={id} />}
        {created && <div className={styles.secret}>
          <CopyValue label="Client Secret" value={created.secret} />
          <p>密鑰只會顯示一次。請直接貼入 OAuth 設定，切勿貼入對話。</p>
        </div>}
        {client && !created && <p>已建立{library ? "唯讀" : "投稿"}憑證。遺失密鑰可以撤銷再建立。</p>}
        <p>{library
          ? (confirm ? "會即時撤銷 Threadsave 閱讀授權。手機同步、收藏同 Pingu 投稿連接會保留。" : "只可讀取已同步收藏。請選 client_secret_basic 同 threadsave.read。")
          : (confirm ? "撤銷會令現有憑證同授權即時失效。已收到嘅稿件會保留。" : "只准投稿、查閱自己嘅稿件狀態同公開標題。發佈需要你另行批准。")}</p>
        {error && <p className={styles.error} role="alert">{error}</p>}
        <div className={styles.controls}>
          {confirm ? <>
            <button className={styles.button} disabled={pending} onClick={() => setConfirm(false)}>取消</button>
            <button className={styles.danger} disabled={pending} onClick={changeConnection}>確認撤銷</button>
          </> : <>
            {id && <button className={styles.danger} disabled={pending} onClick={() => setConfirm(true)}>撤銷連接</button>}
            <button className={id ? styles.primary : styles.button} disabled={pending} onClick={() => dialog.current?.close()}>{created ? "已保存密鑰" : "關閉"}</button>
            {!id && <button className={styles.primary} disabled={pending} onClick={changeConnection}>{library ? "建立唯讀憑證" : "建立投稿憑證"}</button>}
          </>}
        </div>
      </dialog>
    </>
  )
}
