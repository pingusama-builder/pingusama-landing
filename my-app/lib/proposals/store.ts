import { createServiceClient } from "@/lib/supabase/server"
import { createHash } from "node:crypto"
import { InvalidDraft, prepareDraft, prepareSubmission, publicationSlug } from "./prepare"
import {
  tbrDraft, type ArticleKind, type Proposal, type ProposalStatus, type Receipt, type ReviewInput,
  type Sender, type Submission, type Summary, type TbrApproval, type TbrSubmission,
} from "./schema"

export const pageSize = 20
const summaryFields = "id,label,kind,status,received_at,opened_at,revision,batch_id,hero_version" as const
const listFields = summaryFields + ",authors:draft->authors,isbn:draft->>isbn,publisher:draft->>publisher,cover:draft->>cover"

// Keep PostgREST errors (which may contain input data) out of public tool replies.
export function checkDb(error: { code?: string } | null) {
  if (error) throw new Error(error.code === "PGRST205" || error.code === "42P01" ? "missing_schema" : "db_unavailable")
}

export async function submitProposal(sender: Sender, kind: ArticleKind, input: Submission) {
  const dataToSend = await prepareSubmission(kind, input)
  const { data, error } = await createServiceClient().rpc("pingu_submit_proposal", {
    p_owner: sender.owner_id, p_client: sender.client_id, ...dataToSend,
  })
  checkDb(error)
  return data as Receipt | { error: "disconnected" | "request_conflict" | "rate_limited" }
}

export async function submitTbr(sender: Sender, input: TbrSubmission) {
  const problems: { index: number; error: string }[] = []
  const books = input.books.flatMap(({ book_ref, title, request_id, private_note, ...fields }, index) => {
    const parsed = tbrDraft.safeParse({ topic: title, ...fields })
    if (!parsed.success) {
      problems.push({ index, error: "invalid_isbn" })
      return []
    }
    const draft = parsed.data
    const note = private_note || null
    const fingerprint = createHash("sha256").update(JSON.stringify(["tbr", book_ref, draft, note])).digest("hex")
    return [{ index, ref: book_ref, key: request_id || fingerprint, fingerprint, draft, note }]
  })
  if (!books.length) return { items: problems }
  const { data, error } = await createServiceClient().rpc("pingu_submit_tbr", {
    p_owner: sender.owner_id, p_client: sender.client_id, p_books: books,
  })
  checkDb(error)
  if (data.error) return { error: data.error as string }
  const items = data.items as Array<{ index: number } & (Receipt | { error: string })>
  return { items: [...items, ...problems].sort((a, b) => a.index - b.index) }
}

export type TbrDecision = { id: string } & ({ status: "published"; slug: string } | { error: string })
export async function approveTbr(ownerId: string, items: TbrApproval[]): Promise<TbrDecision[]> {
  const { data, error } = await createServiceClient().rpc("pingu_approve_tbr", {
    p_owner: ownerId, p_items: items,
  })
  checkDb(error)
  if (data.error) return items.map(({ id }) => ({ id, error: String(data.error) }))
  return data.items
}

export async function findReceipt(sender: Sender, id: string): Promise<Receipt | null> {
  const { data, error } = await createServiceClient().from("content_proposals")
    .select("proposal_id:id,kind,status,received_at")
    .eq("owner_id", sender.owner_id).eq("client_id", sender.client_id).eq("id", id).maybeSingle()
  checkDb(error)
  return data as Receipt | null
}

export async function listPublicContent(kind: ArticleKind, offset: number, limit: number) {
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

export async function listProposals(ownerId: string, status: ProposalStatus, page: number, batchId?: string) {
  const offset = (page - 1) * pageSize
  const query = createServiceClient().from("content_proposals")
    .select(listFields, { count: "exact" }).eq("owner_id", ownerId).eq("status", status)
  if (batchId) query.eq("batch_id", batchId)
  const { data, count, error } = await query
    .order("received_at", { ascending: false }).order("batch_position").order("id")
    .range(offset, offset + pageSize - 1)
  checkDb(error)
  return { rows: (data ?? []) as unknown as Summary[], count: count ?? 0 }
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
  if (row.kind === "tbr" && action === "publish") {
    const [decision] = await approveTbr(ownerId, [{ id, revision }])
    if ("error" in decision) return { error: decision.error } as const
    return { kind: row.kind, status: decision.status, slug: decision.slug }
  }
  // The browser can send edits only to save. A publish always re-renders
  // the server's saved draft. SQL checks the same revision under a row lock.
  const prepared = action === "save" || action === "publish"
    ? await prepareDraft(row.kind, action === "save" ? edit : row.draft)
    : null
  if (prepared && "cover" in prepared.draft && prepared.draft.cover !== "none" && !row.hero_version) {
    throw new InvalidDraft("呢篇收藏冇同步主圖，請選擇唔用封面。")
  }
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
