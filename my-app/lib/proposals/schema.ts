import { z } from "zod"
import { BLOG_CATEGORIES } from "@/lib/categories"
import { canonicalIsbn } from "@/lib/isbn"

const text = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\u0000]*$/)
const optional = (max: number) => z.string().trim().max(max).regex(/^[^\u0000]*$/).optional()

export const blogDraft = z.strictObject({
  title: text(200),
  content_markdown: text(60000).refine((value) => !value.startsWith("---"), {
    message: "Send the Markdown body without frontmatter or a leading --- line.",
  }).describe("Markdown text only. No frontmatter, HTML embeds or images."),
  category: z.enum(BLOG_CATEGORIES).optional(),
  excerpt: optional(500),
  tags: z.array(text(48).regex(/^[^,，]+$/)).max(12).optional(),
})
const tinkerFields = z.strictObject({
  topic: text(200),
  project: optional(140),
  harness: optional(140),
  prompt: text(40000).describe("The prompt itself, as plain text."),
})
// Only a human editor can add a note to the public source panel.
export const tinkerDraft = tinkerFields.extend({ public_source: optional(2000) })

const envelope = {
  request_id: z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/).optional()
    .describe("Stable per proposal. Reuse for retries. Omit for automatic content deduplication."),
  source: optional(2000).describe("Private source or attribution for the reviewer. Never posted automatically."),
  private_note: optional(4000).describe("Optional private editorial context. Do not include secrets or entire conversations."),
}
export const blogSubmission = blogDraft.extend(envelope)
export const tinkerSubmission = tinkerFields.extend(envelope)

export const maxTbrBatch = 20
const bookText = (max: number) => text(max).regex(/^(?!.*(?:https?:\/\/|data:|www\.))[^\r\n<>]+$/i)
const bookFields = {
  authors: z.array(bookText(200)).max(20).optional().describe("Book authors in printed order, never the Threads poster. Omit if unknown."),
  publisher: bookText(200).optional(),
  isbn: text(32).optional().describe("Confirmed ISBN-10 or ISBN-13 only. Omit if unknown."),
  cover: z.enum(["none", "flat-front", "product-photo"]).optional()
    .describe("Inspect the synced thumbnail first. Use flat-front for a single matching front cover, product-photo for a clear photo of this book alone. Otherwise none. The entire image is proposed."),
}
export const tbrSubmission = z.strictObject({
  books: z.array(z.strictObject({
    book_ref: z.string().regex(/^[0-9a-f]{32}$/).describe("Copy book_ref from a Threadsave 書 search result or get_threadsave_post. Never send a URL or image bytes."),
    title: bookText(500),
    ...bookFields,
    private_note: optional(1000).describe("Optional short reason or uncertainty for the reviewer. Do not copy saved text, links or private notes."),
    request_id: envelope.request_id,
  })).min(1).max(maxTbrBatch).describe("One item per distinct book. Send a single batch, including for one book. Each receives its own decision."),
})
// The inbox's stored label uses topic for non-blog proposals.
export const tbrDraft = z.strictObject({
  topic: bookText(500),
  ...bookFields,
  isbn: text(32).refine(v => /^97[89]/.test(canonicalIsbn(v) ?? "")).transform(v => canonicalIsbn(v)!).optional(),
  authors: bookFields.authors.default([]),
  cover: bookFields.cover.default("none"),
})
export const tbrApprovals = z.array(z.strictObject({
  id: z.uuid(), revision: z.number().int().positive(),
})).min(1).max(maxTbrBatch).refine(items => new Set(items.map(item => item.id)).size === items.length)
export const statusInput = z.strictObject({ proposal_id: z.uuid() })
export const publishedInput = z.strictObject({
  kind: z.enum(["blog", "tinker"]),
  limit: z.number().int().min(1).max(30).optional(),
  offset: z.number().int().min(0).max(1000000).optional(),
})

export const reviewInput = z.strictObject({
  id: z.uuid(),
  revision: z.number().int().positive(),
  action: z.enum(["save", "hold", "resume", "reject", "publish"]),
  edit: z.unknown().optional(),
}).refine((r) => (r.action === "save") === (r.edit !== undefined))

export type BlogDraft = z.infer<typeof blogDraft>
export type TinkerDraft = z.infer<typeof tinkerDraft>
export type TbrDraft = z.infer<typeof tbrDraft>
export type TbrSubmission = z.infer<typeof tbrSubmission>
export type TbrApproval = z.infer<typeof tbrApprovals>[number]
export type Draft = BlogDraft | TinkerDraft | TbrDraft
export type Submission = z.infer<typeof blogSubmission> | z.infer<typeof tinkerSubmission>
export type ReviewInput = z.infer<typeof reviewInput>
export type ArticleKind = "blog" | "tinker"
export type Kind = ArticleKind | "tbr"
export type ProposalStatus = "pending" | "held" | "published" | "rejected"
export type Sender = { owner_id: string; client_id: string }
export type Receipt = {
  proposal_id: string
  kind: Kind
  status: ProposalStatus
  received_at: string
}
export type Summary = {
  id: string
  label: string
  kind: Kind
  status: ProposalStatus
  received_at: string
  opened_at: string | null
  revision: number
  batch_id?: string | null
  hero_version?: string | null
  authors?: string[] | null
  isbn?: string | null
  publisher?: string | null
  cover?: TbrDraft["cover"] | null
}
export type Proposal = Summary & {
  draft: Draft
  private_source: string | null
  private_note: string | null
  published_slug: string | null
}

export const statusNames: Record<ProposalStatus, string> = {
  pending: "待批", held: "擱置", published: "已發佈", rejected: "已拒絕",
}
export const kindNames = { tinker: "燈工房", blog: "Blog", tbr: "Bench TBR" }
export function publicPath(kind: Kind, slug: string) {
  if (kind === "tbr") return "/"
  return kind === "blog" ? "/blog/" + encodeURIComponent(slug) : "/portrait/tinker"
}
