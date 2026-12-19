import {
  EnvelopeError,
  MAX_ATTACHMENT_BYTES,
  MAX_ENTRY_ATTACHMENT_BYTES,
  MAX_TOTAL_STORAGE_BYTES,
  attachmentStoragePath,
  isCoverImageName,
  validateAttachmentList,
  type ParsedAttachment,
} from "@/lib/afterglow/envelope"
import {
  checkRateLimit,
  jsonResponse,
  readBoundedText,
  recordWrite,
  verifyIngestToken,
} from "@/lib/afterglow/http"
import { getAfterglowObjectInfo } from "@/lib/afterglow/storage"
import {
  getAfterglowEntryById,
  getAfterglowStorageUsage,
  updateAfterglowEntry,
} from "@/lib/db/afterglow"

// 返景 two-step direct upload, step 2 — POST /api/afterglow/[id]/confirm-attachments.
// After the skill PUTs the bytes straight to Supabase, it confirms the final
// attachment metadata here. For every `stored` attachment we verify the object
// actually exists at by-hash/<sha256>/<safe_name> AND read its ACTUAL Storage
// metadata size — the client-declared size in the JSON can lie, so the 5 MB
// per-file, 10 MB per-entry and 250 MB trove quotas are re-checked against the
// real object size, and the real size is what gets persisted. Pending entries
// only.
export const runtime = "nodejs"

const MAX_CONFIRM_REQUEST_BYTES = 64 * 1024

export async function POST(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const auth = await verifyIngestToken(req)
  if (!auth.ok) return jsonResponse({ error: auth.error }, auth.status)

  try {
    const limited = await checkRateLimit()
    if (limited) return limited

    const { id } = await ctx.params
    const entry = await getAfterglowEntryById(id)
    if (!entry) return jsonResponse({ error: "Entry not found" }, 404)
    if (entry.status !== "pending") {
      return jsonResponse({ error: "Only pending entries accept uploads" }, 409)
    }

    let body: unknown
    try {
      body = JSON.parse(await readBoundedText(req, MAX_CONFIRM_REQUEST_BYTES))
    } catch {
      return jsonResponse({ error: "Invalid JSON body" }, 400)
    }
    if (!body || typeof body !== "object") {
      return jsonResponse({ error: "attachments is required" }, 400)
    }

    let attachments
    try {
      attachments = validateAttachmentList(
        (body as { attachments?: unknown }).attachments,
      )
    } catch (err) {
      if (err instanceof EnvelopeError) {
        return jsonResponse({ error: err.message }, 400)
      }
      throw err
    }

    // Verify existence + ACTUAL object metadata size for stored attachments.
    const verified: ParsedAttachment[] = []
    let realStoredBytes = 0
    for (const att of attachments) {
      if (att.kind !== "stored") {
        verified.push(att)
        continue
      }
      const path = attachmentStoragePath(att.sha256, att.name)
      const info = await getAfterglowObjectInfo(path)
      if (!info) {
        return jsonResponse(
          { error: `Attachment "${att.name}" was not uploaded to storage` },
          400,
        )
      }
      if (info.size == null) {
        return jsonResponse(
          { error: `Attachment "${att.name}": unable to verify stored size` },
          400,
        )
      }
      if (info.size > MAX_ATTACHMENT_BYTES) {
        return jsonResponse(
          { error: `Attachment "${att.name}": stored file exceeds the 5 MB limit` },
          413,
        )
      }
      realStoredBytes += info.size
      verified.push({ ...att, size: info.size })
    }

    if (realStoredBytes > MAX_ENTRY_ATTACHMENT_BYTES) {
      return jsonResponse(
        { error: "Stored attachments exceed the 10 MB per-entry limit" },
        413,
      )
    }

    // Trove quota against real sizes. Bytes already counted in usage.byHash
    // (same sha256 + same name) are not double-counted.
    const usage = await getAfterglowStorageUsage()
    let additionalTroveBytes = 0
    const countedPaths = new Set<string>()
    for (const att of verified) {
      if (att.kind !== "stored") continue
      const path = attachmentStoragePath(att.sha256, att.name)
      if (countedPaths.has(path)) continue
      countedPaths.add(path)
      const existing = usage.byHash[att.sha256]
      if (existing && existing.name === att.name) continue
      additionalTroveBytes += att.size
    }
    if (usage.totalBytes + additionalTroveBytes > MAX_TOTAL_STORAGE_BYTES) {
      return jsonResponse(
        { error: "Trove storage quota exceeded (250 MB)" },
        413,
      )
    }

    // Reconcile the display-face (cover) selection with the REAL verified
    // attachment list: if the chosen cover was downgraded to a pointer or
    // failed to upload, drop the reference so the public room falls back to
    // the text layout instead of rendering a broken image.
    const coverOk = (name: string | null): boolean =>
      !!name &&
      verified.some(
        (a) => a.name === name && a.kind === "stored" && isCoverImageName(a.name),
      )
    const coverName = coverOk(entry.cover_name) ? entry.cover_name : null
    const coverPosterName =
      coverName && coverOk(entry.cover_poster_name) ? entry.cover_poster_name : null

    await updateAfterglowEntry(id, {
      attachments: verified,
      cover_name: coverName,
      cover_poster_name: coverPosterName,
      updated_at: new Date().toISOString(),
    })
    await recordWrite("confirm-attachments")
    return jsonResponse({ ok: true, attachments: verified }, 200)
  } catch {
    return jsonResponse({ error: "Confirm failed; retry later" }, 503)
  }
}
