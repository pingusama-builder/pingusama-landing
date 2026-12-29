"use client"

import Link from "next/link"
import { useRef, useState, useTransition, type ReactNode } from "react"
import { approveTbrAction } from "@/app/admin/proposals/actions"
import { kindNames, type Summary } from "@/lib/proposals/schema"
import TbrCover from "./TbrCover"
import styles from "./Inbox.module.css"

type Row = Summary & { date: string }
const key = (row: Row) => row.id + ":" + row.revision
const withCover = (row: Row) => !!row.cover && row.cover !== "none"
function byline(row: Row) {
  return [row.authors?.join("、") || "未提供作者", row.publisher, row.isbn].filter(Boolean).join(" · ")
}

export default function InboxRows({ rows, filtered, children }: {
  rows: Row[]; filtered: boolean; children: ReactNode
}) {
  const [picked, setPicked] = useState<string[]>([])
  const [checking, setChecking] = useState<Row[]>([])
  const [images, setImages] = useState<Record<string, boolean>>({})
  const [busy, start] = useTransition()
  const [report, setReport] = useState<{ added: number; errors: string[] } | null>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  const books = rows.filter(row => row.kind === "tbr" && row.status === "pending")
  const selected = books.filter(row => picked.includes(key(row)))
  const all = selected.length === books.length
  const ready = checking.filter(row => !withCover(row) || images[row.id])
  const waiting = checking.some(row => withCover(row) && images[row.id] === undefined)

  function confirm() {
    setChecking(selected)
    setImages({})
    dialog.current?.showModal()
  }
  function approve() {
    if (!ready.length || waiting || busy) return
    const skipped = checking.filter(row => !ready.includes(row)).map(row => "《" + row.label + "》未能預覽封面，今次略過。")
    dialog.current?.close()
    setReport(null)
    start(async () => {
      try {
        const result = await approveTbrAction(ready.map(({ id, revision }) => ({ id, revision })))
        if (!result.ok) return setReport({ added: 0, errors: [result.error] })
        const errors = result.items.flatMap(item => item.error
          ? ["《" + ready.find(row => row.id === item.id)?.label + "》" + item.error] : [])
        setReport({ added: result.items.length - errors.length, errors: [...skipped, ...errors] })
        setPicked([])
      } catch {
        setReport({ added: 0, errors: ["未能確認結果，請重新載入待批箱核對。"] })
      }
    })
  }

  return <>
    {report && <div role="status" className={report.errors.length ? styles.error : styles.notice}>
      {report.added > 0 && <p>已加入 {report.added} 本到公開 TBR。 <Link href="/admin/bench">查看書架 →</Link></p>}
      {report.errors.map((message, i) => <p key={i}>{message}</p>)}
    </div>}
    {books.length > 0 && <div className={styles.bulk} aria-busy={busy}>
      <label><input type="checkbox" checked={all} disabled={busy} onChange={() => setPicked(all ? [] : books.map(key))} />
        {filtered ? "全選呢批" : "全選本頁書目"} · {books.length} 本</label>
      <button type="button" className={styles.primary} disabled={busy || !selected.length} onClick={confirm}>
        {busy ? "加入緊…" : "批量批准" + (selected.length ? " · " + selected.length + " 本" : "")}
      </button>
    </div>}
    {rows.length === 0 ? children : <ul>
      {rows.map(row => {
        const selectable = row.kind === "tbr" && row.status === "pending"
        const checked = picked.includes(key(row))
        const time = <time dateTime={row.received_at}>{row.date}</time>
        const title = <span className={styles.label}>
          {!row.opened_at && <span className={styles.unread} aria-label="未讀" title="未讀" />}
          {row.label}
        </span>
        const detail = "/admin/proposals/" + row.id
        return <li key={key(row)} className={selectable ? styles.bookRow : undefined} data-picked={checked}>
          {selectable ? <>
            <label className={styles.check}>
              <input type="checkbox" checked={checked} disabled={busy} aria-label={"選擇《" + row.label + "》"}
                onChange={() => setPicked(current => checked ? current.filter(k => k !== key(row)) : [...current, key(row)])} />
            </label>
            <Link href={detail} prefetch={false} className={styles.bookLink}>
              <TbrCover title={row.label} version={withCover(row) ? row.hero_version : null} />
              <span className={styles.bookDetails}>
                <span><span className={styles.kind} data-kind="tbr">Bench TBR</span> {time}</span>
                {title}<small>{byline(row)}</small>
                {!withCover(row) && row.hero_version && <small>有主圖未選用 · 可逐本改選</small>}
              </span>
              <span className={styles.arrow} aria-hidden="true">→</span>
            </Link>
            {!filtered && row.batch_id && <Link href={"/admin/proposals?batch=" + row.batch_id} prefetch={false}
              className={styles.batchLink}>睇同批</Link>}
          </> : <Link prefetch={false} className={styles.letter} href={detail}>
            <span className={styles.kind} data-kind={row.kind}>{kindNames[row.kind]}</span>
            {title}{time}<span className={styles.arrow} aria-hidden="true">→</span>
          </Link>}
        </li>
      })}
    </ul>}
    <dialog ref={dialog} aria-labelledby="approve-books" className={styles.dialog} onClose={() => setChecking([])}>
      <p className={styles.kicker}>Bench · TBR</p>
      <h2 id="approve-books">加入公開書架？</h2>
      <p>請逐本核對。揀咗封面嘅書會公開整張相片，之後刪除私人收藏亦會保留書封。來源同私人備註會留喺後台。</p>
      {checking.map(row => <div key={key(row)} className={styles.confirmRow}>
        <TbrCover title={row.label} version={withCover(row) ? row.hero_version : null}
          onReady={ok => setImages(current => ({ ...current, [row.id]: ok }))} />
        <div><b>{row.label}</b><small>{byline(row)}</small>
          {images[row.id] === false && <small>未能預覽，今次略過</small>}
        </div>
      </div>)}
      <div className={styles.controls}>
        <button type="button" className={styles.button} onClick={() => dialog.current?.close()}>取消</button>
        <button type="button" className={styles.primary} disabled={busy || waiting || !ready.length} onClick={approve}>
          {waiting ? "載入封面…" : "確認加入 " + ready.length + " 本"}
        </button>
      </div>
    </dialog>
  </>
}
