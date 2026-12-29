"use client"

import Link from "next/link"
import { useEffect, useRef, useState, useTransition, type FormEvent } from "react"
import { markReadAction, reviewAction } from "@/app/admin/proposals/actions"
import { BLOG_CATEGORIES } from "@/lib/categories"
import { kindNames, publicPath, statusNames, type Draft, type Proposal, type ReviewInput } from "@/lib/proposals/schema"
import PostBody from "@/components/PostBody"
import TbrCover from "./TbrCover"
import styles from "./Inbox.module.css"

function EditFields({ draft, version }: { draft: Draft; version?: string | null }) {
  if ("authors" in draft) {
    return <>
      <label className={styles.field}>書名<input name="topic" required maxLength={500} defaultValue={draft.topic} /></label>
      <label className={styles.field}>作者（每行一位）<textarea name="authors" rows={2} defaultValue={draft.authors.join("\n")} /></label>
      <div className={styles.pair}>
        <label className={styles.field}>出版社<input name="publisher" maxLength={200} defaultValue={draft.publisher} /></label>
        <label className={styles.field}>ISBN<input name="isbn" maxLength={32} defaultValue={draft.isbn} placeholder="未確認可留空" /></label>
      </div>
      <div className={styles.bookPreview}>
        {version && <TbrCover title={draft.topic} version={version} />}
        <label className={styles.field}>公開封面
          <select name="cover" defaultValue={draft.cover}>
            <option value="none">唔用封面</option>
            {version && <option value="flat-front">用主圖 · 正面書封</option>}
            {version && <option value="product-photo">用主圖 · 書本相片</option>}
          </select>
          <small>{version ? "選用會公開成張主圖。請留意相中人物、帳號名同私人資料。" : "收藏冇同步主圖。入書架後可以喺 Bench 補封面。"}</small>
        </label>
      </div>
    </>
  }
  if ("prompt" in draft) {
    return <>
      <label className={styles.field}>主題<input name="topic" required maxLength={200} defaultValue={draft.topic} /></label>
      <div className={styles.pair}>
        <label className={styles.field}>項目<input name="project" maxLength={140} defaultValue={draft.project} /></label>
        <label className={styles.field}>模型／工具<input name="harness" maxLength={140} defaultValue={draft.harness} /></label>
      </div>
      <label className={styles.field}>提示詞<textarea name="prompt" required rows={12} maxLength={40000} defaultValue={draft.prompt} /></label>
      <label className={styles.field}>公開來源註解（選填）<textarea name="public_source" rows={3} maxLength={2000} defaultValue={draft.public_source} />
        <small>只會公開你喺呢度填寫嘅註解。下方私人資料會留喺待批箱。</small>
      </label>
    </>
  }
  return <>
    <label className={styles.field}>標題<input name="title" required maxLength={200} defaultValue={draft.title} /></label>
    <div className={styles.pair}>
      <label className={styles.field}>分類
        <select name="category" defaultValue={draft.category ?? ""}>
          <option value="">未分類</option>
          {BLOG_CATEGORIES.map((c) => <option key={c}>{c}</option>)}
        </select>
      </label>
      <label className={styles.field}>標籤（逗號分隔）<input name="tags" defaultValue={draft.tags?.join(", ")} /></label>
    </div>
    <label className={styles.field}>摘要<textarea name="excerpt" rows={3} maxLength={500} defaultValue={draft.excerpt} placeholder="留空會自動摘錄正文" /></label>
    <label className={styles.field}>正文 · Markdown<textarea name="content_markdown" required rows={16} maxLength={60000} defaultValue={draft.content_markdown} /></label>
  </>
}

function Preview({ row, html, excerpt, onReady }: {
  row: Proposal; html: string | null; excerpt: string | null; onReady: (ok: boolean) => void
}) {
  const { draft } = row
  if ("authors" in draft) {
    return <div className={styles.bookPreview}>
      <TbrCover title={draft.topic} version={draft.cover !== "none" ? row.hero_version : null}
        publishedId={draft.cover !== "none" ? row.published_slug : null} onReady={onReady} />
      <div>
        <h1>{draft.topic}</h1>
        <p>{draft.authors.join("、") || "未提供作者"}</p>
        {draft.publisher && <p>{draft.publisher}</p>}
        {draft.isbn && <p>ISBN {draft.isbn}</p>}
        <small>{draft.cover === "none" ? "只加入書目" : draft.cover === "flat-front" ? "正面書封" : "書本相片"}</small>
      </div>
    </div>
  }
  if ("prompt" in draft) {
    return <>
      <h1>{draft.topic}</h1>
      {(draft.project || draft.harness) && <p className={styles.meta}>{[draft.project, draft.harness].filter(Boolean).join(" · ")}</p>}
      <p className={styles.prompt}>{draft.prompt}</p>
      {draft.public_source && <p className={styles.source}>來源 · {draft.public_source}</p>}
    </>
  }
  return <>
    <h1>{draft.title}</h1>
    {(draft.category || draft.tags?.length) ? (
      <p className={styles.meta}>{[draft.category, ...(draft.tags ?? []).map((s) => "#" + s)].filter(Boolean).join(" · ")}</p>
    ) : null}
    {excerpt && <p className={styles.summary}><b>摘要</b>{excerpt}</p>}
    <PostBody html={html ?? ""} />
  </>
}

export default function ProposalReview({ row, html, excerpt, received }: {
  row: Proposal; html: string | null; excerpt: string | null; received: string
}) {
  const [edit, setEdit] = useState(false)
  const [busy, start] = useTransition()
  const [error, setError] = useState("")
  const [stale, setStale] = useState(false)
  const [readFailed, setReadFailed] = useState(false)
  const [coverReady, setCoverReady] = useState<boolean | null>(null)
  const [decision, setDecision] = useState<"publish" | "reject">("publish")
  const dialog = useRef<HTMLDialogElement>(null)
  const readSent = useRef(false)
  const active = row.status === "pending" || row.status === "held"
  const book = "authors" in row.draft ? row.draft : null
  const usesImage = !!book && book.cover !== "none"

  useEffect(() => {
    // A prefetched link or a GET cannot consume an unread receipt.
    if (row.opened_at || readSent.current) return
    readSent.current = true
    void markReadAction(row.id).then((ok) => setReadFailed(!ok)).catch(() => setReadFailed(true))
  }, [row.id, row.opened_at])

  function submit(action: ReviewInput["action"], draft?: unknown) {
    dialog.current?.close()
    setError("")
    start(async () => {
      try {
        const result = await reviewAction({ id: row.id, revision: row.revision, action, edit: draft })
        if (!result.ok) {
          setError(result.error)
          setStale("stale" in result && !!result.stale)
        } else setEdit(false)
      } catch {
        setError("連線中斷，請重新載入確認稿件狀態。")
      }
    })
  }

  function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const data = new FormData(e.currentTarget)
    const fields: Record<string, unknown> = Object.fromEntries(data)
    if (row.kind === "blog") {
      if (!fields.category) delete fields.category
      fields.tags = String(fields.tags).split(/[,，]/).map((tag) => tag.trim()).filter(Boolean)
    }
    if (book) {
      fields.authors = String(fields.authors).split(/\r?\n/).map(a => a.trim()).filter(Boolean)
      if (!String(fields.publisher).trim()) delete fields.publisher
      if (!String(fields.isbn).trim()) delete fields.isbn
    }
    submit("save", fields)
  }

  function confirm(action: "publish" | "reject") {
    setDecision(action)
    dialog.current?.showModal()
  }

  return (
    <div className={styles.review}>
      <div className={styles.reviewHead}>
        <span className={styles.kind} data-kind={row.kind}>{kindNames[row.kind]}</span>
        <span>{statusNames[row.status]} · 第 {row.revision} 版</span>
        <time dateTime={row.received_at}>收到於 {received}</time>
      </div>
      {readFailed && <p role="status">未能儲存已讀狀態。</p>}
      {row.status === "published" && row.published_slug && (
        <p role="status" className={styles.notice}>已發佈到 {kindNames[row.kind]}。 <Link href={publicPath(row.kind, row.published_slug)}>{book ? "前往首頁書架" : "查看公開內容"} →</Link></p>
      )}
      {row.status === "rejected" && <p className={styles.notice} role="status">已拒絕呢份稿件，內容會留喺私人待批箱。</p>}
      {edit && active ? (
        <form id="proposal-edit" className={styles.paper} onSubmit={save}>
          <h1>{book ? "編輯書目" : "編輯稿件"}</h1>
          <fieldset disabled={busy}><EditFields draft={row.draft} version={row.hero_version} /></fieldset>
        </form>
      ) : (
        <article className={styles.paper} aria-label="公開內容預覽">
          <p className={styles.kicker}>{row.status === "published" ? "發佈時內容" : "公開內容預覽"}</p>
          <Preview row={row} html={html} excerpt={excerpt} onReady={setCoverReady} />
          {usesImage && active && coverReady === false && <p className={styles.error} role="alert">未能預覽封面，請重新載入，或者編輯後選擇唔用封面。</p>}
        </article>
      )}
      {(row.private_source || row.private_note) && <aside className={styles.private}>
        <h2>私人資料 · 不會公開</h2>
        {row.private_source && <p><b>投稿來源</b>{book
          ? <a href={"https://www.threads.com/t/" + encodeURIComponent(row.private_source)} target="_blank" rel="noopener noreferrer">Threadsave · 書 ↗</a>
          : row.private_source}</p>}
        {book && row.batch_id && <p><Link href={"/admin/proposals?status=" + row.status + "&batch=" + row.batch_id}>查看同批書目 →</Link></p>}
        {book && !usesImage && active && row.hero_version && !edit && <p>收藏有主圖，暫時未選用。可以喺「編輯」查看同改選。</p>}
        {row.private_note && <p><b>給編輯的話</b>{row.private_note}</p>}
      </aside>}
      {error && <p className={styles.error} role="alert">{error} {stale &&
        <button className={styles.button} onClick={() => window.location.reload()}>重新載入</button>}</p>}
      {/* Remount the button group on mode changes. Otherwise the clicked
          Edit button can become the form's submitter before its default action. */}
      {active && <div key={edit ? "edit" : "review"} className={styles.actionBar} aria-busy={busy}>
        {edit ? <>
          <button type="button" disabled={busy} className={styles.button} onClick={() => { setEdit(false); setError("") }}>取消編輯</button>
          <button disabled={busy || stale} className={styles.primary} form="proposal-edit" type="submit">儲存並預覽</button>
        </> : <>
          <button type="button" disabled={busy || stale} className={styles.danger} onClick={() => confirm("reject")}>拒絕</button>
          <button type="button" disabled={busy || stale} className={styles.button} onClick={() => setEdit(true)}>編輯</button>
          {row.status === "pending" ? <>
            <button disabled={busy || stale} className={styles.button} onClick={() => submit("hold")}>擱置</button>
            <button disabled={busy || stale || (usesImage && !coverReady)} className={styles.primary} onClick={() => confirm("publish")}>{book ? "批准加入 TBR" : "批准發佈"}</button>
          </> : <button disabled={busy || stale} className={styles.primary} onClick={() => submit("resume")}>移回待批</button>}
        </>}
      </div>}
      <dialog ref={dialog} className={styles.dialog} aria-labelledby="confirm-heading">
        <p className={styles.kicker}>{kindNames[row.kind]} · 第 {row.revision} 版</p>
        <h2 id="confirm-heading">{book ? (decision === "publish" ? "加入公開 TBR？" : "拒絕呢本書？") : decision === "publish" ? "確認公開呢份稿？" : "拒絕呢份稿？"}</h2>
        <p>〈{row.label}〉</p>
        <p>{decision === "publish" ? (book
          ? (usesImage ? "會公開書目同預覽中嘅整張相片。日後移除私人收藏，公開封面仍會保留。" : "只公開書目。來源同私人備註會留喺待批箱。")
          : "確認後會即時發佈預覽內容。私人資料會留喺後台。") : "拒絕後會保留紀錄，呢份稿件將無法再編輯或發佈。"}</p>
        <div className={styles.controls}>
          <button className={styles.button} onClick={() => dialog.current?.close()}>取消</button>
          <button className={decision === "publish" ? styles.primary : styles.danger}
            disabled={busy || (decision === "publish" && usesImage && !coverReady)} onClick={() => submit(decision)}>{decision === "publish" ? (book ? "確認加入" : "確認發佈") : "確認拒絕"}</button>
        </div>
      </dialog>
    </div>
  )
}
