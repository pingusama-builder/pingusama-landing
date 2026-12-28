import { z } from "zod"
import { BLOG_CATEGORIES } from "@/lib/categories"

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
export type Draft = BlogDraft | TinkerDraft
export type Submission = z.infer<typeof blogSubmission> | z.infer<typeof tinkerSubmission>
export type ReviewInput = z.infer<typeof reviewInput>
export type Kind = "blog" | "tinker"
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
export const kindNames = { tinker: "燈工房", blog: "Blog" }
export function publicPath(kind: Kind, slug: string) {
  return kind === "blog" ? "/blog/" + encodeURIComponent(slug) : "/portrait/tinker"
}
