import { createHash } from "node:crypto"
import { renderMarkdownBody } from "@/lib/markdown"
import { sanitizeSlug } from "@/lib/slug"
import { blogDraft, tbrDraft, tinkerDraft, type ArticleKind, type Draft, type Kind, type Submission } from "./schema"

export class InvalidDraft extends Error {}

export async function prepareDraft(kind: Kind, value: unknown) {
  if (kind === "tbr") {
    const book = tbrDraft.safeParse(value)
    if (!book.success) throw new InvalidDraft("請檢查書名、作者同 ISBN。未能確認嘅 ISBN 可以留空。")
    return { draft: book.data, html: null, excerpt: null }
  }
  const parsed = (kind === "blog" ? blogDraft : tinkerDraft).safeParse(value)
  if (!parsed.success) throw new InvalidDraft("請檢查必填欄位、字數、分類及標籤。正文請移除開首嘅 --- 同文章設定。")
  const draft: Draft = parsed.data
  if ("prompt" in draft) return { draft, html: null, excerpt: null }
  const { html, excerpt } = await renderMarkdownBody(draft.content_markdown)
  if (!html || /<img\b/i.test(html)) throw new InvalidDraft("Blog 只收文字，請移除圖片並保留可顯示嘅正文。")
  return { draft, html, excerpt: draft.excerpt || excerpt }
}

export async function prepareSubmission(kind: ArticleKind, input: Submission) {
  const { request_id, source, private_note, ...content } = input
  const { draft } = await prepareDraft(kind, content)
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([kind, draft, source || null, private_note || null]))
    .digest("hex")
  return {
    p_kind: kind,
    p_draft: draft,
    p_key: request_id || fingerprint,
    p_fingerprint: fingerprint,
    p_source: source || null,
    p_note: private_note || null,
  }
}

// Avoid check-then-insert races, including titles that sanitize to the same slug.
export function publicationSlug(id: string, kind: Kind, draft: Draft): string {
  const title = "title" in draft ? draft.title : draft.topic
  const base = sanitizeSlug(title).slice(0, 70).replace(/-+$/, "") || (kind === "blog" ? "post" : "entry")
  return base + "-" + id.replaceAll("-", "").slice(0, 12)
}
