"use client"

import { useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import {
  AfterglowEntry,
  AfterglowHoldType,
  AfterglowKind,
  AfterglowStatus,
} from "@/lib/db/afterglow"
import {
  AfterglowEntryFormData,
  saveAfterglowEntryAction,
} from "@/app/admin/afterglow/actions"
import { previewAfterglowBodyMarkdown } from "@/app/admin/afterglow/preview"
import PostBody from "@/components/PostBody"

function toDatetimeLocal(iso: string | undefined): string {
  if (!iso) return ""
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return ""
  const pad = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

const EMPTY_FORM: AfterglowEntryFormData = {
  slug: "",
  title: "",
  kind: "note",
  summary: "",
  hold_type: "settled",
  hold_reason: "",
  project_name: "",
  project_slug: "",
  project_remote: "",
  git_version: "unversioned",
  git_commit: "",
  git_branch: "",
  git_dirty: false,
  crystallised_at: "",
  harness: "",
  prompt_ref: "",
  tags: "",
  body_markdown: "",
  cover_name: "",
  cover_poster_name: "",
  status: "pending",
  sort_order: "0",
}

function entryToForm(entry: AfterglowEntry): AfterglowEntryFormData {
  return {
    slug: entry.slug,
    title: entry.title,
    kind: entry.kind,
    summary: entry.summary,
    hold_type: entry.hold_type,
    hold_reason: entry.hold_reason ?? "",
    project_name: entry.project_name,
    project_slug: entry.project_slug,
    project_remote: entry.project_remote ?? "",
    git_version: entry.git_version,
    git_commit: entry.git_commit ?? "",
    git_branch: entry.git_branch ?? "",
    git_dirty: entry.git_dirty,
    crystallised_at: toDatetimeLocal(entry.crystallised_at),
    harness: entry.harness ?? "",
    prompt_ref: entry.prompt_ref ?? "",
    tags: (entry.tags ?? []).join(", "),
    body_markdown: entry.body_markdown,
    cover_name: entry.cover_name ?? "",
    cover_poster_name: entry.cover_poster_name ?? "",
    status: entry.status,
    sort_order: String(entry.sort_order ?? 0),
  }
}

export default function AfterglowEditor({
  entry,
}: {
  entry?: AfterglowEntry
}) {
  const router = useRouter()
  const [form, setForm] = useState<AfterglowEntryFormData>(
    entry ? entryToForm(entry) : EMPTY_FORM,
  )
  const [error, setError] = useState("")
  const [isPending, startTransition] = useTransition()
  const [previewHtml, setPreviewHtml] = useState("")
  const [showPreview, setShowPreview] = useState(false)

  function update<K extends keyof AfterglowEntryFormData>(
    field: K,
    value: AfterglowEntryFormData[K],
  ) {
    setForm((prev) => ({ ...prev, [field]: value }))
  }

  async function handlePreview() {
    if (!form.body_markdown.trim()) {
      setShowPreview(false)
      return
    }
    const html = await previewAfterglowBodyMarkdown(form.body_markdown)
    setPreviewHtml(html)
    setShowPreview(true)
  }

  function handleSubmit(statusOverride?: AfterglowStatus) {
    startTransition(async () => {
      const result = await saveAfterglowEntryAction(
        { ...form, status: statusOverride ?? form.status },
        entry?.id,
      )
      if (!result.success) {
        setError(result.error)
        return
      }
      router.push("/admin/afterglow")
      router.refresh()
    })
  }

  const inputCls =
    "px-3 py-2 rounded-[var(--radius)] border border-[var(--line)] bg-[var(--bg-card)] text-[var(--walnut)] focus:outline-none focus:ring-2 focus:ring-[var(--terracotta)]"

  const imageAttachments = (entry?.attachments ?? []).filter(
    (a) => a.kind === "stored" && /\.(png|jpe?g|webp|gif|svg)$/i.test(a.name),
  )

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault()
        handleSubmit()
      }}
      className="editor-main flex flex-col gap-4"
    >
      {error && (
        <div className="detail" style={{ borderColor: "var(--terracotta)" }}>
          <p className="detail-desc" style={{ color: "var(--terracotta-d)" }}>
            {error}
          </p>
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="flex flex-col gap-1">
          <label htmlFor="title" className="text-sm font-semibold">
            標題 title <span style={{ color: "var(--terracotta)" }}>*</span>
          </label>
          <input
            id="title"
            type="text"
            value={form.title}
            onChange={(e) => update("title", e.target.value)}
            required
            className={inputCls}
          />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor="slug" className="text-sm font-semibold">
            Slug
          </label>
          <input
            id="slug"
            type="text"
            value={form.slug}
            onChange={(e) => update("slug", e.target.value)}
            placeholder="leave blank to auto-generate"
            className={inputCls}
          />
        </div>
      </div>

      <div className="flex flex-col gap-1">
        <label htmlFor="summary" className="text-sm font-semibold">
          結晶總結 summary（≤280 字）<span style={{ color: "var(--terracotta)" }}>*</span>
        </label>
        <textarea
          id="summary"
          value={form.summary}
          onChange={(e) => update("summary", e.target.value)}
          rows={3}
          required
          className={inputCls}
        />
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="flex flex-col gap-1">
          <label htmlFor="kind" className="text-sm font-semibold">
            品類 kind
          </label>
          <select
            id="kind"
            value={form.kind}
            onChange={(e) => update("kind", e.target.value as AfterglowKind)}
            className={inputCls}
          >
            <option value="code">器 code</option>
            <option value="proposal">策 proposal</option>
            <option value="file">卷 file</option>
            <option value="note">札 note</option>
          </select>
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor="hold_type" className="text-sm font-semibold">
            境況 hold_type
          </label>
          <select
            id="hold_type"
            value={form.hold_type}
            onChange={(e) => update("hold_type", e.target.value as AfterglowHoldType)}
            className={inputCls}
          >
            <option value="blocked">受阻 blocked</option>
            <option value="steeping">沉澱 steeping</option>
            <option value="settled">已成 settled</option>
          </select>
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor="status" className="text-sm font-semibold">
            狀態 status
          </label>
          <select
            id="status"
            value={form.status}
            onChange={(e) => update("status", e.target.value as AfterglowStatus)}
            className={inputCls}
          >
            <option value="pending">待看 pending</option>
            <option value="published">入眼 published</option>
            <option value="archived">收起 archived</option>
          </select>
        </div>
      </div>

      <div className="flex flex-col gap-1">
        <label htmlFor="hold_reason" className="text-sm font-semibold">
          存境之由 hold_reason（受阻／沉澱必填，≤160 字）
        </label>
        <input
          id="hold_reason"
          type="text"
          value={form.hold_reason}
          onChange={(e) => update("hold_reason", e.target.value)}
          className={inputCls}
        />
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="flex flex-col gap-1">
          <label htmlFor="project_name" className="text-sm font-semibold">
            諸處 project_name <span style={{ color: "var(--terracotta)" }}>*</span>
          </label>
          <input
            id="project_name"
            type="text"
            value={form.project_name}
            onChange={(e) => update("project_name", e.target.value)}
            required
            className={inputCls}
          />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor="project_slug" className="text-sm font-semibold">
            project_slug (auto if blank)
          </label>
          <input
            id="project_slug"
            type="text"
            value={form.project_slug}
            onChange={(e) => update("project_slug", e.target.value)}
            className={inputCls}
          />
        </div>
      </div>

      <div className="flex flex-col gap-1">
        <label htmlFor="project_remote" className="text-sm font-semibold">
          project_remote (host/owner/repo)
        </label>
        <input
          id="project_remote"
          type="text"
          value={form.project_remote}
          onChange={(e) => update("project_remote", e.target.value)}
          placeholder="github.com/robin/repo"
          className={inputCls}
        />
      </div>

      <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
        <div className="flex flex-col gap-1">
          <label htmlFor="git_version" className="text-sm font-semibold">
            git.version
          </label>
          <input
            id="git_version"
            type="text"
            value={form.git_version}
            onChange={(e) => update("git_version", e.target.value)}
            className={inputCls}
          />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor="git_branch" className="text-sm font-semibold">
            git.branch
          </label>
          <input
            id="git_branch"
            type="text"
            value={form.git_branch}
            onChange={(e) => update("git_branch", e.target.value)}
            className={inputCls}
          />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor="git_commit" className="text-sm font-semibold">
            git.commit
          </label>
          <input
            id="git_commit"
            type="text"
            value={form.git_commit}
            onChange={(e) => update("git_commit", e.target.value)}
            className={inputCls}
          />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor="crystallised_at" className="text-sm font-semibold">
            crystallised_at
          </label>
          <input
            id="crystallised_at"
            type="datetime-local"
            value={form.crystallised_at}
            onChange={(e) => update("crystallised_at", e.target.value)}
            className={inputCls}
          />
        </div>
      </div>

      <label className="inline-flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={form.git_dirty}
          onChange={(e) => update("git_dirty", e.target.checked)}
        />
        git dirty（＊未定稿）
      </label>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="flex flex-col gap-1">
          <label htmlFor="harness" className="text-sm font-semibold">
            harness
          </label>
          <input
            id="harness"
            type="text"
            value={form.harness}
            onChange={(e) => update("harness", e.target.value)}
            className={inputCls}
          />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor="prompt_ref" className="text-sm font-semibold">
            prompt_ref（燈工房 slug）
          </label>
          <input
            id="prompt_ref"
            type="text"
            value={form.prompt_ref}
            onChange={(e) => update("prompt_ref", e.target.value)}
            className={inputCls}
          />
        </div>
        <div className="flex flex-col gap-1">
          <label htmlFor="sort_order" className="text-sm font-semibold">
            sort_order
          </label>
          <input
            id="sort_order"
            type="number"
            value={form.sort_order}
            onChange={(e) => update("sort_order", e.target.value)}
            className={inputCls}
          />
        </div>
      </div>

      <div className="flex flex-col gap-1">
        <label htmlFor="tags" className="text-sm font-semibold">
          tags（逗號分隔）
        </label>
        <input
          id="tags"
          type="text"
          value={form.tags}
          onChange={(e) => update("tags", e.target.value)}
          placeholder="design, handoff"
          className={inputCls}
        />
      </div>

      <div className="flex flex-col gap-1">
        <label htmlFor="body_markdown" className="text-sm font-semibold">
          結晶正文 body_markdown
        </label>
        <textarea
          id="body_markdown"
          value={form.body_markdown}
          onChange={(e) => update("body_markdown", e.target.value)}
          rows={12}
          className={`${inputCls} font-mono text-sm`}
        />
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handlePreview}
            disabled={isPending || !form.body_markdown.trim()}
            className="pill cursor-pointer"
          >
            Preview markdown
          </button>
          <span className="text-xs text-[var(--walnut-soft)]">
            Save 時會經 rehype-sanitize 轉成 body_html。
          </span>
        </div>
        {showPreview && previewHtml && (
          <div className="detail" style={{ marginTop: 4 }}>
            <p className="detail-eyebrow mb-2">Preview</p>
            <PostBody html={previewHtml} />
          </div>
        )}
      </div>

      {entry && (
        <div className="detail flex flex-col gap-2">
          <p className="detail-eyebrow">附件 attachments</p>
          {entry.attachments.length > 0 ? (
            <ul className="text-sm">
              {entry.attachments.map((a) => (
                <li key={`${a.sha256}:${a.name}`} className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-xs">{a.name}</span>
                  <span className="text-xs text-[var(--walnut-soft)]">
                    {a.kind} · {a.size} bytes
                  </span>
                  {form.cover_name === a.name && (
                    <span className="text-xs">★ 展示面</span>
                  )}
                  <a
                    href={`/api/afterglow/attachments/${entry.id}/${encodeURIComponent(a.name)}`}
                    target="_blank"
                    rel="noopener"
                    className="open-link"
                  >
                    下載
                  </a>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-xs text-[var(--walnut-soft)]">
              未有附件（附件由外部 skill 簽名直傳）。
            </p>
          )}

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className="flex flex-col gap-1">
              <label htmlFor="cover_name" className="text-sm font-semibold">
                展示面 cover（返景房卡片頂圖）
              </label>
              <select
                id="cover_name"
                value={form.cover_name}
                onChange={(e) => update("cover_name", e.target.value)}
                className={inputCls}
              >
                <option value="">— 無（文字優先）—</option>
                {imageAttachments.map((a) => (
                  <option key={`${a.sha256}:${a.name}`} value={a.name}>
                    {a.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex flex-col gap-1">
              <label htmlFor="cover_poster_name" className="text-sm font-semibold">
                動態 cover 靜止海報（可選）
              </label>
              <select
                id="cover_poster_name"
                value={form.cover_poster_name}
                onChange={(e) => update("cover_poster_name", e.target.value)}
                disabled={!form.cover_name}
                className={inputCls}
              >
                <option value="">— 無 —</option>
                {imageAttachments.map((a) => (
                  <option key={`${a.sha256}:${a.name}`} value={a.name}>
                    {a.name}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <span className="text-xs text-[var(--walnut-soft)]">
            附件由外部 skill 簽名直傳；後台只讀展示（admin 可預覽下載）。展示面只可以揀已存嘅圖片附件（png / jpg / webp / gif / svg）；海報係 prefers-reduced-motion 時嘅靜態後備。
          </span>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={() => handleSubmit("pending")}
          disabled={isPending}
          className="pill cursor-pointer"
        >
          {isPending ? "Saving..." : "Save 待看"}
        </button>
        <button
          type="button"
          onClick={() => handleSubmit("published")}
          disabled={isPending}
          className="pill live cursor-pointer"
        >
          {isPending ? "Publishing..." : "入眼 Publish"}
        </button>
      </div>
    </form>
  )
}
