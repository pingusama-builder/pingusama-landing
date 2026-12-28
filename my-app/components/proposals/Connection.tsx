"use client"

import { useRef, useState, useTransition } from "react"
import { connectAction, disconnectAction } from "@/app/admin/proposals/actions"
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

export default function Connection({ client, endpoint, redirectUri }: {
  client: ClientInfo | null; endpoint: string; redirectUri: string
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
          const result = await connectAction(redirect)
          if (result.ok) setCreated(result)
          else setError(result.error)
        } else {
          const result = await disconnectAction(id)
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
      <button className={styles.button} onClick={() => dialog.current?.showModal()}>
        {id ? "管理 Dot 連接" : "連接 Dot"}
      </button>
      <dialog ref={dialog} className={styles.dialog} aria-labelledby="connection-heading"
        onCancel={(e) => { if (pending) e.preventDefault() }}
        onClose={() => { setCreated(null); setConfirm(false); setError("") }}>
        <p className={styles.kicker}>ChatGPT · OAuth</p>
        <h2 id="connection-heading">連接 Dot</h2>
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
        {client && !created && <p>已建立投稿憑證。遺失密鑰可以撤銷再建立。</p>}
        <p>{confirm ? "撤銷會令現有憑證同授權即時失效。已收到嘅稿件會保留。" : "只准投稿、查閱自己嘅稿件狀態同公開標題。發佈需要你另行批准。"}</p>
        {error && <p className={styles.error} role="alert">{error}</p>}
        <div className={styles.controls}>
          {confirm ? <>
            <button className={styles.button} disabled={pending} onClick={() => setConfirm(false)}>取消</button>
            <button className={styles.danger} disabled={pending} onClick={changeConnection}>確認撤銷</button>
          </> : <>
            {id && <button className={styles.danger} disabled={pending} onClick={() => setConfirm(true)}>撤銷連接</button>}
            <button className={id ? styles.primary : styles.button} disabled={pending} onClick={() => dialog.current?.close()}>{created ? "已保存密鑰" : "關閉"}</button>
            {!id && <button className={styles.primary} disabled={pending} onClick={changeConnection}>建立投稿憑證</button>}
          </>}
        </div>
      </dialog>
    </>
  )
}
