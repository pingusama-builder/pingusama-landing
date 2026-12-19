"use server"

import { randomBytes } from "node:crypto"
import { revalidatePath } from "next/cache"
import { requireAdmin } from "@/lib/auth"
import {
  createAfterglowEntry,
  deleteAfterglowEntry,
  getAfterglowEntries,
  getAfterglowEntryById,
  getAfterglowEntryBySlug,
  getAfterglowIngestKeyMeta,
  getAfterglowSlugs,
  setAfterglowIngestKeyHash,
  updateAfterglowEntry,
  type AfterglowEntry,
  type AfterglowHoldType,
  type AfterglowKind,
  type AfterglowStatus,
} from "@/lib/db/afterglow"
import {
  computeDedupeKey,
  normalizeProjectRemote,
  projectSlugify,
  validateCoverNames,
} from "@/lib/afterglow/envelope"
import { renderAfterglowBodyHtml } from "@/lib/afterglow/render"
import { sha256Hex } from "@/lib/afterglow/http"
import { removeUnreferencedAfterglowObjects } from "@/lib/afterglow/cleanup"
import { sanitizeSlug } from "@/lib/slug"

// 返景 admin server actions. EVERY exported action calls requireAdmin() first
// (HANDOFF.md §4 G3): /api/* is not covered by middleware, and server actions
// are a separate network entry point that must gate itself.

function revalidateAfterglow() {
  revalidatePath("/portrait/afterglow")
  revalidatePath("/api/afterglow-entries")
  revalidatePath("/admin/afterglow")
}

export async function getAdminAfterglowEntries(
  options: { status?: AfterglowStatus; holdType?: AfterglowHoldType; limit?: number } = {},
): Promise<AfterglowEntry[]> {
  await requireAdmin()
  return getAfterglowEntries({ ...options, limit: options.limit ?? 500 })
}

export async function getAdminAfterglowEntryBySlug(
  slug: string,
): Promise<AfterglowEntry | null> {
  await requireAdmin()
  return getAfterglowEntryBySlug(slug)
}

export type AfterglowEntryFormData = {
  slug: string
  title: string
  kind: AfterglowKind
  summary: string
  hold_type: AfterglowHoldType
  hold_reason: string
  project_name: string
  project_slug: string
  project_remote: string
  git_version: string
  git_commit: string
  git_branch: string
  git_dirty: boolean
  crystallised_at: string
  harness: string
  prompt_ref: string
  tags: string
  body_markdown: string
  cover_name: string
  cover_poster_name: string
  status: AfterglowStatus
  sort_order: string
}

function resolveSlug(title: string, slug: string, existing: Set<string>, existingId?: string): string {
  let next = sanitizeSlug(slug.trim() || title.trim())
  if (!next) next = `afterglow-${Date.now().toString(36)}`
  // When editing an existing row its own current slug is not a collision.
  let candidate = next
  let n = 2
  while (existing.has(candidate) && candidate !== existingId) {
    candidate = `${next}-${n}`
    n += 1
  }
  return candidate
}

function normalizeDate(input: string): string {
  const s = input.trim()
  if (!s) return new Date().toISOString()
  const ms = Date.parse(s)
  if (!Number.isFinite(ms)) throw new Error("Invalid crystallised_at date")
  return new Date(ms).toISOString()
}

export async function saveAfterglowEntryAction(
  formData: AfterglowEntryFormData,
  existingId?: string,
): Promise<{ success: true; entry: AfterglowEntry } | { success: false; error: string }> {
  try {
    await requireAdmin()

    const title = formData.title.trim()
    if (!title) throw new Error("title is required")
    const summary = formData.summary.trim()
    if (!summary) throw new Error("summary is required")
    if (Array.from(summary).length > 280) throw new Error("summary too long (max 280 chars)")

    const holdType = formData.hold_type
    if (!["blocked", "steeping", "settled"].includes(holdType)) {
      throw new Error("Invalid hold_type")
    }
    const holdReasonRaw = formData.hold_reason.trim()
    if ((holdType === "blocked" || holdType === "steeping") && !holdReasonRaw) {
      throw new Error("hold_reason is required for blocked / steeping")
    }
    if (Array.from(holdReasonRaw).length > 160) throw new Error("hold_reason too long (max 160 chars)")
    const holdReason = holdReasonRaw || null

    const projectName = formData.project_name.trim()
    if (!projectName) throw new Error("project_name is required")
    const projectSlug = sanitizeSlug(formData.project_slug.trim()) || projectSlugify(projectName)
    const gitCommit = formData.git_commit.trim() || null

    const tags = formData.tags
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean)

    const bodyHtml = await renderAfterglowBodyHtml(formData.body_markdown)

    const existingSlugs = new Set(await getAfterglowSlugs())
    let currentSlug: string | undefined
    let currentAttachments: AfterglowEntry["attachments"] = []
    if (existingId) {
      const current = await getAfterglowEntryById(existingId)
      currentSlug = current?.slug
      currentAttachments = current?.attachments ?? []
      existingSlugs.delete(currentSlug ?? "")
    }

    // 展示面 (cover): optional; must be one of this entry's stored image
    // attachments. The public room simply omits the image when cover_name is
    // null, so existing entries keep the text-first layout untouched.
    const coverName = formData.cover_name?.trim() || null
    const coverPosterName = formData.cover_poster_name?.trim() || null
    validateCoverNames(currentAttachments, coverName, coverPosterName)
    const slug = existingId && formData.slug.trim() === currentSlug
      ? currentSlug!
      : resolveSlug(title, formData.slug, existingSlugs, currentSlug)

    const payload = {
      slug,
      title,
      kind: formData.kind,
      summary,
      hold_type: holdType,
      hold_reason: holdReason,
      project_slug: projectSlug,
      project_name: projectName,
      project_remote: normalizeProjectRemote(formData.project_remote),
      git_version: formData.git_version.trim() || "unversioned",
      git_commit: gitCommit,
      git_branch: formData.git_branch.trim() || null,
      git_dirty: Boolean(formData.git_dirty),
      crystallised_at: normalizeDate(formData.crystallised_at),
      harness: formData.harness.trim() || null,
      prompt_ref: formData.prompt_ref.trim() || null,
      tags,
      body_markdown: formData.body_markdown,
      body_html: bodyHtml,
      cover_name: coverName,
      cover_poster_name: coverPosterName,
      status: formData.status,
      sort_order: Number.parseInt(formData.sort_order, 10) || 0,
      dedupe_key: computeDedupeKey({ projectSlug, gitCommit, title }),
    }

    const entry = existingId
      ? await updateAfterglowEntry(existingId, { ...payload, updated_at: new Date().toISOString() })
      : await createAfterglowEntry({ ...payload, attachments: [] })

    revalidateAfterglow()
    return { success: true, entry }
  } catch (err) {
    const message = err instanceof Error ? err.message : "Failed to save afterglow entry"
    return { success: false, error: message }
  }
}

export async function setAfterglowStatusAction(
  id: string,
  status: AfterglowStatus,
): Promise<{ success: true; entry: AfterglowEntry } | { success: false; error: string }> {
  try {
    await requireAdmin()
    const entry = await updateAfterglowEntry(id, {
      status,
      updated_at: new Date().toISOString(),
    })
    revalidateAfterglow()
    return { success: true, entry }
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Failed to update status",
    }
  }
}

export async function settleAfterglowAction(
  id: string,
): Promise<{ success: true; entry: AfterglowEntry } | { success: false; error: string }> {
  try {
    await requireAdmin()
    const entry = await updateAfterglowEntry(id, {
      hold_type: "settled",
      hold_reason: null,
      updated_at: new Date().toISOString(),
    })
    revalidateAfterglow()
    return { success: true, entry }
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Failed to mark settled",
    }
  }
}

export async function deleteAfterglowEntryAction(
  id: string,
): Promise<{ success: true } | { success: false; error: string }> {
  try {
    await requireAdmin()
    const entry = await getAfterglowEntryById(id)
    await deleteAfterglowEntry(id)
    if (entry) {
      const stored = (entry.attachments ?? [])
        .filter((a) => a.kind === "stored" && a.sha256)
        .map((a) => ({ sha256: a.sha256, name: a.name }))
      await removeUnreferencedAfterglowObjects(stored)
    }
    revalidateAfterglow()
    return { success: true }
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Failed to delete afterglow entry",
    }
  }
}

// ── External ingest key (production-generated, Threadsave-style) ───────────
// The admin generates/rotates/revokes a random 32-byte token here; only its
// sha256 hash is persisted (setAfterglowIngestKeyHash). The plaintext token
// is returned to the admin ONCE and never stored or logged.

export async function getAdminAfterglowIngestKeyMeta(): Promise<{
  active: boolean
  rotated_at: string | null
}> {
  await requireAdmin()
  return getAfterglowIngestKeyMeta()
}

export async function rotateAfterglowIngestKeyAction(): Promise<
  | { success: true; token: string }
  | { success: false; error: string }
> {
  try {
    await requireAdmin()
    const token = randomBytes(32).toString("hex")
    await setAfterglowIngestKeyHash(sha256Hex(token))
    revalidateAfterglow()
    return { success: true, token }
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Failed to rotate ingest key",
    }
  }
}

export async function revokeAfterglowIngestKeyAction(): Promise<
  { success: true } | { success: false; error: string }
> {
  try {
    await requireAdmin()
    await setAfterglowIngestKeyHash(null)
    revalidateAfterglow()
    return { success: true }
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Failed to revoke ingest key",
    }
  }
}
