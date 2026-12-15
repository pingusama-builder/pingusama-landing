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
import {
  afterglowObjectExists,
  createAfterglowUploadUrl,
} from "@/lib/afterglow/storage"
import {
  getAfterglowEntryById,
  getAfterglowStorageUsage,
} from "@/lib/db/afterglow"

// 返景 two-step direct upload — POST /api/afterglow/[id]/upload-urls.
// Receives ONLY tiny JSON metadata (a few hundred bytes). Validates the
// suffix allowlist, the 5 MB per-file / 10 MB per-entry / 250 MB trove caps,
// then either marks a path as reusable (the ACTUAL Storage object at
// by-hash/<sha256>/<safe_name> already exists — content addressed, zero
// re-upload) or mints a short-lived Supabase signed upload URL. Reuse is
// checked against real Storage per PATH (not a DB sha map): the storage key
// includes the file name, so the same sha256 under a different filename
// (bar.ts vs foo.ts) is a DIFFERENT object and must be uploaded — otherwise
// confirm/download would 400/404. File BYTES are PUT directly from the skill
// to Supabase — never through Vercel.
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

    // Per-entry attachment budget: existing stored attachments + new files.
    let entryStoredBytes = 0
    const existingEntryKeys = new Set<string>()
    for (const att of entry.attachments ?? []) {
      if (att.kind !== "stored") continue
      existingEntryKeys.add(`${att.sha256}:${att.name}`)
      entryStoredBytes += att.size || 0
    }

    const usage = await getAfterglowStorageUsage()

    // Real-Storage existence check per unique storage path (cached per path).
    const existsByPath: Record<string, boolean> = {}
    async function pathExists(path: string): Promise<boolean> {
      if (path in existsByPath) return existsByPath[path]
      const ok = await afterglowObjectExists(path)
      existsByPath[path] = ok
      return ok
    }

    let newEntryBytes = 0
    let newTroveBytes = 0
    const countedNewPaths = new Set<string>()

    for (const f of files) {
      const key = `${f.sha256}:${f.name}`
      if (existingEntryKeys.has(key)) continue
      newEntryBytes += f.size
      const path = attachmentStoragePath(f.sha256, f.name)
      if (countedNewPaths.has(path)) continue
      countedNewPaths.add(path)
      if (!(await pathExists(path))) {
        newTroveBytes += f.size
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

    const mintedByPath: Record<string, string> = {}

    for (const f of files) {
      const path = attachmentStoragePath(f.sha256, f.name)
      if (await pathExists(path)) {
        out.push({
          name: f.name,
          sha256: f.sha256,
          action: "reuse",
          path,
        })
        continue
      }
      if (mintedByPath[path]) {
        out.push({
          name: f.name,
          sha256: f.sha256,
          action: "reuse",
          path,
        })
        continue
      }
      const target = await createAfterglowUploadUrl(path)
      if (!target) {
        return jsonResponse({ error: "Failed to mint upload URL" }, 502)
      }
      mintedByPath[path] = path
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
