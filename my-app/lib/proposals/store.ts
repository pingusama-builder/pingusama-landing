import { createServiceClient } from "@/lib/supabase/server"
import { prepareDraft, prepareSubmission, publicationSlug } from "./prepare"
import {
  type Kind, type Proposal, type ProposalStatus, type Receipt, type ReviewInput,
  type Sender, type Submission, type Summary,
} from "./schema"

export const pageSize = 20
const summaryFields = "id,label,kind,status,received_at,opened_at,revision" as const

// Keep PostgREST errors (which may contain input data) out of public tool replies.
export function checkDb(error: { code?: string } | null) {
  if (error) throw new Error(error.code === "PGRST205" || error.code === "42P01" ? "missing_schema" : "db_unavailable")
}

export async function submitProposal(sender: Sender, kind: Kind, input: Submission) {
  const dataToSend = await prepareSubmission(kind, input)
  const { data, error } = await createServiceClient().rpc("pingu_submit_proposal", {
    p_owner: sender.owner_id, p_client: sender.client_id, ...dataToSend,
  })
  checkDb(error)
  return data as Receipt | { error: "disconnected" | "request_conflict" | "rate_limited" }
}

export async function findReceipt(sender: Sender, id: string): Promise<Receipt | null> {
  const { data, error } = await createServiceClient().from("content_proposals")
    .select("proposal_id:id,kind,status,received_at")
    .eq("owner_id", sender.owner_id).eq("client_id", sender.client_id).eq("id", id).maybeSingle()
  checkDb(error)
  return data as Receipt | null
}

export async function listPublicContent(kind: Kind, offset: number, limit: number) {
  const blog = kind === "blog"
  const { data, error } = await createServiceClient().from(blog ? "posts" : "tinker_entries")
    .select(blog ? "slug,title" : "slug,topic")
    .eq("status", "published").order(blog ? "published_at" : "created_at", { ascending: false })
    .order("slug").range(offset, offset + limit)
  checkDb(error)
  return { kind, items: (data ?? []).slice(0, limit), next_offset: (data?.length ?? 0) > limit ? offset + limit : null }
}

export async function unreadCount(ownerId: string) {
  const { count, error } = await createServiceClient().from("content_proposals")
    .select("id", { count: "exact", head: true }).eq("owner_id", ownerId)
    .eq("status", "pending").is("opened_at", null)
  checkDb(error)
  return count ?? 0
}

export async function listProposals(ownerId: string, status: ProposalStatus, page: number) {
  const offset = (page - 1) * pageSize
  const { data, count, error } = await createServiceClient().from("content_proposals")
    .select(summaryFields, { count: "exact" }).eq("owner_id", ownerId).eq("status", status)
    .order("received_at", { ascending: false }).order("id")
    .range(offset, offset + pageSize - 1)
  checkDb(error)
  return { rows: (data ?? []) as Summary[], count: count ?? 0 }
}

export async function getProposal(ownerId: string, id: string) {
  const { data, error } = await createServiceClient().from("content_proposals")
    .select(summaryFields + ",draft,private_source,private_note,published_slug")
    .eq("owner_id", ownerId).eq("id", id).maybeSingle()
  checkDb(error)
  return data as unknown as Proposal | null
}

export async function markOpened(ownerId: string, id: string) {
  const { error } = await createServiceClient().from("content_proposals")
    .update({ opened_at: new Date().toISOString() })
    .eq("owner_id", ownerId).eq("id", id).is("opened_at", null)
  checkDb(error)
}

export async function reviewProposal(ownerId: string, input: ReviewInput) {
  const { id, revision, action, edit } = input
  const row = await getProposal(ownerId, id)
  if (!row || row.revision !== revision) return { error: "stale" } as const
  // The browser can send edits only to save. A publish always re-renders
  // the server's saved draft. SQL checks the same revision under a row lock.
  const prepared = action === "save" || action === "publish"
    ? await prepareDraft(row.kind, action === "save" ? edit : row.draft)
    : null
  const { data, error } = await createServiceClient().rpc("pingu_review_proposal", {
    p_owner: ownerId, p_id: id, p_revision: revision, p_action: action,
    p_edit: action === "save" ? prepared?.draft : null,
    p_slug: action === "publish" ? publicationSlug(id, row.kind, row.draft) : null,
    p_html: action === "publish" ? prepared?.html : null,
    p_excerpt: action === "publish" ? prepared?.excerpt : null,
  })
  checkDb(error)
  if (data.error) return { error: data.error as string } as const
  return { kind: row.kind, status: data.status as ProposalStatus, slug: data.slug as string | null }
}
