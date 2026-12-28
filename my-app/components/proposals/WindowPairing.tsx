"use client"

import { useActionState } from "react"
import styles from "./Inbox.module.css"

export type PairState = { code?: string; error?: string }

export default function WindowPairing({ action, library = false }: {
  library?: boolean
  action: (previous: PairState, form: FormData) => Promise<PairState>
}) {
  const [{ code, error }, submit, pending] = useActionState(action, {})
  return (
    <form action={submit} className={styles.pairing} lang="zh-HK">
      {code ? <>
        <p>保留呢個分頁。請喺已登入 Pingu 嘅視窗打開「{library ? "Threadsave → Dots 連接" : "待批箱"}」，揀「確認另一個視窗」，輸入以下配對碼，再按「{library ? "允許唯讀查詢" : "允許投稿"}」。</p>
        <label className={styles.field}>
          配對碼
          <input value={code} readOnly autoComplete="off" onFocus={(e) => e.target.select()} />
        </label>
        <p>配對碼五分鐘內有效。只可以喺自己嘅 Pingu 後台輸入，唔好傳畀其他人。</p>
      </> : <p>已經喺另一個視窗登入 Pingu？可以喺嗰邊批准呢次連接。</p>}
      {error && <p role="alert" className={styles.error}>{error}</p>}
      <div className={styles.controls}>
        {code && <button className={styles.primary} name="step" value="finish" disabled={pending}>已批准，返回 ChatGPT</button>}
        <button className={styles.button} name="step" value="start" disabled={pending}>
          {code ? "重新配對" : "用另一個視窗確認"}
        </button>
      </div>
      <p>或者喺呢個視窗登入 Pingu</p>
    </form>
  )
}
