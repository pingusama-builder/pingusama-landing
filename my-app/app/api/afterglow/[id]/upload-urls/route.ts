import {
  MAX_ATTACHMENT_BYTES,
  MAX_ENTRY_ATTACHMENT_BYTES,
  MAX_TOTAL_STORAGE_BYTES,
  attachmentStoragePath,
  isAllowedAttachmentName,
  isSafeAttachmentName,
} from "@/lib/afterglow/envelope"
import {
  checkRateLimit,
  jsonResponse,
  readBoundedText,
  recordWrite,
  verifyIngestToken,
} from "@/lib/afterglow/http"
import { createAfterglowUploadUrl } from "@/lib/afterglow/storage"
import {
  getAfterglowEntryById,
  getAfterglowStorageUsage,
} from "@/lib/db/afterglow"

// 返景 two-step direct upload — POST /api/afterglow/[id]/upload-urls.
// Receives ONLY tiny JSON metadata (a few hundred bytes). Validates the
// suffix allowlist, the 5 MB per-file / 10 MB per-entry / 250 MB trove caps,
// then either marks a sha256 as reusable (already stored — content addressed,
// zero re-upload) or mints a short-lived Supabase signed upload URL. The file
// BYTES are PUT directly from the skill to Supabase — never through Vercel.
export const runtime = "nodejs"

const MAX_URL_REQUEST_BYTES = 64 * 1024

interface UploadFileInput {
  name: string
  size: number
  sha256: string
}

function parseFiles(raw: unknown): UploadFileInput[] | string {
  if (!raw || typeof raw !== "object") return "files is required"
  const files = (raw as { files?: unknown }).files
  if (!Array.isArray(files) || files.length === 0) return "files must be a non-empty list"
  if (files.length > 50) return "Too many files (max 50)"
  const out: UploadFileInput[] = []
  for (const f of files) {
    if (!f || typeof f !== "object") return "Each file must be an object"
    const o = f as Record<string, unknown>
    const name = typeof o.name === "string" ? o.name.trim() : ""
    if (!isSafeAttachmentName(name)) return `Invalid file name: "${name}"`
    if (!isAllowedAttachmentName(name)) {
      return `File type not allowed: "${name}" — use a pointer attachment instead`
    }
    const sha = typeof o.sha256 === "string" ? o.sha256.trim().toLowerCase() : ""
    if (!/^[a-f0-9]{64}$/.test(sha)) return `Attachment "${name}": sha256 must be 64 hex characters`
    if (typeof o.size !== "number" || !Number.isSafeInteger(o.size) || o.size <= 0) {
      return `Attachment "${name}": size must be a positive integer`
    }
    if (o.size > MAX_ATTACHMENT_BYTES) {
      return `Attachment "${name}": exceeds the 5 MB per-file limit`
    }
    out.push({ name, size: o.size, sha256: sha })
  }
  return out
}

export async function POST(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const auth = verifyIngestToken(req)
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
      body = JSON.parse(await readBoundedText(req, MAX_URL_REQUEST_BYTES))
    } catch {
      return jsonResponse({ error: "Invalid JSON body" }, 400)
    }

    const files = parseFiles(body)
    if (typeof files === "string") {
      // Suffix allowlist failures are 400; size failures are 413.
      const isSize = /5 MB|10 MB|250 MB/.test(files)
      return jsonResponse({ error: files }, isSize ? 413 : 400)
    }

    const usage = await getAfterglowStorageUsage()

    // Per-entry attachment budget: existing stored attachments + new files.
    let entryStoredBytes = 0
    const existingEntryKeys = new Set<string>()
    for (const att of entry.attachments ?? []) {
      if (att.kind !== "stored") continue
      const key = `${att.sha256}:${att.name}`
      existingEntryKeys.add(key)
      entryStoredBytes += att.size || 0
    }
    let newEntryBytes = 0
    let newTroveBytes = 0
    const plannedNew: Record<string, { path: string; size: number; name: string }> = {}

    for (const f of files) {
      const key = `${f.sha256}:${f.name}`
      if (existingEntryKeys.has(key)) continue
      newEntryBytes += f.size
      const known = usage.byHash[f.sha256] || plannedNew[f.sha256]
      if (!known) {
        newTroveBytes += f.size
        plannedNew[f.sha256] = {
          path: attachmentStoragePath(f.sha256, f.name),
          size: f.size,
          name: f.name,
        }
      }
    }

    if (entryStoredBytes + newEntryBytes > MAX_ENTRY_ATTACHMENT_BYTES) {
      return jsonResponse(
        { error: "Attachments exceed the 10 MB per-entry limit" },
        413,
      )
    }
    if (usage.totalBytes + newTroveBytes > MAX_TOTAL_STORAGE_BYTES) {
      return jsonResponse(
        { error: "Trove storage quota exceeded (250 MB)" },
        413,
      )
    }

    const out: Array<{
      name: string
      sha256: string
      action: "reuse" | "upload"
      path: string
      uploadUrl?: string
      token?: string
    }> = []

    const mintedByHash: Record<string, string> = {}

    for (const f of files) {
      const known = usage.byHash[f.sha256]
      if (known) {
        out.push({
          name: f.name,
          sha256: f.sha256,
          action: "reuse",
          path: attachmentStoragePath(f.sha256, known.name),
        })
        continue
      }
      if (mintedByHash[f.sha256]) {
        out.push({
          name: f.name,
          sha256: f.sha256,
          action: "reuse",
          path: mintedByHash[f.sha256],
        })
        continue
      }
      const path = plannedNew[f.sha256].path
      const target = await createAfterglowUploadUrl(path)
      if (!target) {
        return jsonResponse({ error: "Failed to mint upload URL" }, 502)
      }
      mintedByHash[f.sha256] = path
      out.push({
        name: f.name,
        sha256: f.sha256,
        action: "upload",
        path,
        uploadUrl: target.uploadUrl,
        token: target.token,
      })
    }

    await recordWrite("upload-urls")
    return jsonResponse({ files: out }, 200)
  } catch {
    return jsonResponse({ error: "Upload URL request failed; retry later" }, 503)
  }
}
