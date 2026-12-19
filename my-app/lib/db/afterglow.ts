import { createServiceClient } from "@/lib/supabase/server"

// 返景 (afterglow) — 燈工房's twin trove. Mirrors lib/db/tinker.ts: all access
// is service-role (the table has RLS enabled with ZERO anon/authenticated
// policies, so direct PostgREST scraping of body_markdown / dedupe_key is
// impossible). Public reads happen only through /api/afterglow-entries which
// explicitly filters status='published' and maps via toPublicShape().
//
// SECURITY BOUNDARY (site-aware chatbot): lib/chat/** may import ONLY the
// read-only `getPublishedAfterglowEntries` reader. No write/mutation helper
// here may ever be imported by lib/chat/** or app/api/chat/**.

export type AfterglowKind = "code" | "proposal" | "file" | "note"
export type AfterglowHoldType = "blocked" | "steeping" | "settled"
export type AfterglowStatus = "pending" | "published" | "archived"

export interface AfterglowAttachment {
  name: string
  kind: "stored" | "pointer"
  repo_path: string | null
  size: number
  sha256: string
  external_url: string | null
}

export interface AfterglowEntry {
  id: string
  slug: string
  title: string
  kind: AfterglowKind
  summary: string
  hold_type: AfterglowHoldType
  hold_reason: string | null
  project_slug: string
  project_name: string
  project_remote: string | null
  git_version: string
  git_commit: string | null
  git_branch: string | null
  git_dirty: boolean
  crystallised_at: string
  harness: string | null
  prompt_ref: string | null
  tags: string[]
  body_markdown: string
  body_html: string
  attachments: AfterglowAttachment[]
  cover_name: string | null
  cover_poster_name: string | null
  status: AfterglowStatus
  sort_order: number
  dedupe_key: string
  created_at: string
  updated_at: string
}

export type CreateAfterglowEntryInput = Omit<
  AfterglowEntry,
  "id" | "created_at" | "updated_at"
>

export type UpdateAfterglowEntryInput = Partial<
  Omit<AfterglowEntry, "id" | "created_at">
>

function getClient() {
  return createServiceClient()
}

function handleError(error: { message: string } | null): void {
  if (error) throw new Error(error.message)
}

function normalizeRow(row: AfterglowEntry | null): AfterglowEntry | null {
  if (!row) return null
  return {
    ...row,
    attachments: Array.isArray(row.attachments) ? row.attachments : [],
    tags: Array.isArray(row.tags) ? row.tags : [],
    cover_name: typeof row.cover_name === "string" ? row.cover_name : null,
    cover_poster_name: typeof row.cover_poster_name === "string" ? row.cover_poster_name : null,
  }
}

/** Public-safe read of PUBLISHED entries only. This is the ONLY afterglow DB
 *  function the chatbot awareness path is allowed to import (G2). */
export async function getPublishedAfterglowEntries(): Promise<AfterglowEntry[]> {
  const client = getClient()
  const { data, error } = await client
    .from("afterglow_entries")
    .select("*")
    .eq("status", "published")
    .order("sort_order", { ascending: true })
    .order("crystallised_at", { ascending: false })

  handleError(error)
  return (data ?? []).map(normalizeRow) as AfterglowEntry[]
}

export async function getAfterglowEntries(
  options: { status?: AfterglowStatus; holdType?: AfterglowHoldType; limit?: number } = {},
): Promise<AfterglowEntry[]> {
  const client = getClient()
  let query = client.from("afterglow_entries").select("*")

  if (options.status) query = query.eq("status", options.status)
  if (options.holdType) query = query.eq("hold_type", options.holdType)

  query = query
    .order("sort_order", { ascending: true })
    .order("crystallised_at", { ascending: false })

  if (typeof options.limit === "number") {
    query = query.range(0, options.limit - 1)
  }

  const { data, error } = await query
  handleError(error)
  return (data ?? []).map(normalizeRow) as AfterglowEntry[]
}

export async function getAfterglowEntryById(id: string): Promise<AfterglowEntry | null> {
  const client = getClient()
  const { data, error } = await client
    .from("afterglow_entries")
    .select("*")
    .eq("id", id)
    .maybeSingle()

  handleError(error)
  return normalizeRow((data as AfterglowEntry | null) ?? null)
}

export async function getAfterglowEntryBySlug(slug: string): Promise<AfterglowEntry | null> {
  const client = getClient()
  const { data, error } = await client
    .from("afterglow_entries")
    .select("*")
    .eq("slug", slug)
    .maybeSingle()

  handleError(error)
  return normalizeRow((data as AfterglowEntry | null) ?? null)
}

export async function findAfterglowEntriesByDedupeKey(
  dedupeKey: string,
): Promise<AfterglowEntry[]> {
  const client = getClient()
  const { data, error } = await client
    .from("afterglow_entries")
    .select("*")
    .eq("dedupe_key", dedupeKey)
    .order("created_at", { ascending: false })

  handleError(error)
  return (data ?? []).map(normalizeRow) as AfterglowEntry[]
}

export async function getAfterglowSlugs(): Promise<string[]> {
  const client = getClient()
  const { data, error } = await client.from("afterglow_entries").select("slug")
  handleError(error)
  return ((data ?? []) as { slug: string }[]).map((r) => r.slug)
}

export async function createAfterglowEntry(
  input: CreateAfterglowEntryInput,
): Promise<AfterglowEntry> {
  if (!input.slug || !input.title || !input.summary) {
    throw new Error("Missing required afterglow entry fields: slug, title, summary")
  }

  const client = getClient()
  const { data, error } = await client
    .from("afterglow_entries")
    .insert(input)
    .select()
    .single()

  handleError(error)
  if (!data) throw new Error("Failed to create afterglow entry: no data returned")
  return normalizeRow(data as AfterglowEntry)!
}

export async function updateAfterglowEntry(
  id: string,
  input: UpdateAfterglowEntryInput,
): Promise<AfterglowEntry> {
  const client = getClient()
  const { data, error } = await client
    .from("afterglow_entries")
    .update(input)
    .eq("id", id)
    .select()
    .single()

  handleError(error)
  if (!data) throw new Error("Failed to update afterglow entry: no data returned")
  return normalizeRow(data as AfterglowEntry)!
}

export async function deleteAfterglowEntry(id: string): Promise<void> {
  const client = getClient()
  const { error } = await client.from("afterglow_entries").delete().eq("id", id)
  handleError(error)
}

/** Aggregate stored-attachment usage across the whole trove. Bytes are
 *  counted once per sha256 (content addressing means a duplicate hash is one
 *  physical object in the private bucket). Used to enforce the 250 MB quota
 *  and to display `Storage: X MB / 250 MB` in /admin/afterglow. */
export async function getAfterglowStorageUsage(): Promise<{
  totalBytes: number
  byHash: Record<string, { size: number; name: string }>
}> {
  const entries = await getAfterglowEntries({ limit: 5000 })
  const byHash: Record<string, { size: number; name: string }> = {}
  for (const entry of entries) {
    for (const att of entry.attachments ?? []) {
      if (att.kind !== "stored") continue
      if (!att.sha256) continue
      if (!byHash[att.sha256]) {
        byHash[att.sha256] = { size: att.size || 0, name: att.name }
      }
    }
  }
  const totalBytes = Object.values(byHash).reduce((sum, v) => sum + v.size, 0)
  return { totalBytes, byHash }
}

// ── Rate limiting (30 write requests / hour, no Redis/KV) ────────────────────
export async function countRecentAfterglowWrites(sinceIso: string): Promise<number> {
  const client = getClient()
  const { count, error } = await client
    .from("afterglow_write_events")
    .select("id", { count: "exact", head: true })
    .gte("created_at", sinceIso)
  handleError(error)
  return count ?? 0
}

export async function recordAfterglowWrite(kind: string): Promise<void> {
  const client = getClient()
  const { error } = await client.from("afterglow_write_events").insert({ kind })
  handleError(error)
}

// ── External ingest key (production-generated, Threadsave-style) ─────────────
// Single active key row (id = 1). Only the sha256 hex hash is stored; the
// plaintext token is generated in /admin/afterglow and returned to the admin
// once. key_hash NULL = revoked / never generated (fail closed).

export async function getAfterglowIngestKeyHash(): Promise<string | null> {
  const client = getClient()
  const { data, error } = await client
    .from("afterglow_ingest_keys")
    .select("key_hash")
    .eq("id", 1)
    .maybeSingle()
  handleError(error)
  const hash = (data as { key_hash?: string | null } | null)?.key_hash ?? null
  return typeof hash === "string" && hash.trim() ? hash.trim() : null
}

export async function getAfterglowIngestKeyMeta(): Promise<{
  active: boolean
  rotated_at: string | null
}> {
  const client = getClient()
  const { data, error } = await client
    .from("afterglow_ingest_keys")
    .select("key_hash, rotated_at")
    .eq("id", 1)
    .maybeSingle()
  handleError(error)
  const row = data as { key_hash?: string | null; rotated_at?: string | null } | null
  return {
    active: typeof row?.key_hash === "string" && row.key_hash.trim().length > 0,
    rotated_at: row?.rotated_at ?? null,
  }
}

/** Upsert the single active key hash (or pass null to revoke). */
export async function setAfterglowIngestKeyHash(hash: string | null): Promise<void> {
  const client = getClient()
  const now = new Date().toISOString()
  const { error } = await client.from("afterglow_ingest_keys").upsert(
    {
      id: 1,
      key_hash: hash,
      rotated_at: hash ? now : null,
      updated_at: now,
    },
    { onConflict: "id" },
  )
  handleError(error)
}

/** Delete rate-limit log rows older than the given ISO timestamp (7-day
 *  retention, piggybacked on /admin/afterglow mount — no cron on Hobby). */
export async function deleteAfterglowWriteEventsBefore(beforeIso: string): Promise<void> {
  const client = getClient()
  const { error } = await client
    .from("afterglow_write_events")
    .delete()
    .lt("created_at", beforeIso)
  handleError(error)
}
