import {
  MAX_ENVELOPE_BYTES,
  EnvelopeError,
  attachmentStoragePath,
  parseAfterglowEnvelope,
} from "@/lib/afterglow/envelope"
import {
  BodyTooLargeError,
  checkRateLimit,
  jsonResponse,
  readBoundedText,
  recordWrite,
  verifyIngestToken,
} from "@/lib/afterglow/http"
import { renderAfterglowBodyHtml } from "@/lib/afterglow/render"
import { afterglowObjectExists } from "@/lib/afterglow/storage"
import {
  createAfterglowEntry,
  findAfterglowEntriesByDedupeKey,
  getAfterglowSlugs,
  updateAfterglowEntry,
} from "@/lib/db/afterglow"
import { sanitizeSlug } from "@/lib/slug"

// 返景 external ingest — POST /api/afterglow/ingest.
// Body = the unified `.afterglow.md` envelope (text/markdown; utf-8).
// - Bearer AFTERGLOW_INGEST_TOKEN (timingSafeEqual over sha256 digests).
// - Stream-bounded at 200 KB (413 on overflow).
// - Idempotent by dedupe_key = sha256(project_slug + ":" + commit + ":" + title):
//   an existing PENDING row is updated in place (200); otherwise a NEW pending
//   row is created (201) — including when the dedupe key already exists as
//   published/archived (re-crystallising after publication never mutates the
//   public row).
// - ALWAYS writes status = 'pending' (frontmatter status is ignored).
export const runtime = "nodejs"

function uniqueSlug(base: string, existing: Set<string>): string {
  let candidate = base
  let n = 2
  while (existing.has(candidate)) {
    candidate = `${base}-${n}`
    n += 1
  }
  return candidate
}

export async function POST(req: Request) {
  const auth = await verifyIngestToken(req)
  if (!auth.ok) return jsonResponse({ error: auth.error }, auth.status)

  const contentType = (req.headers.get("content-type") ?? "").toLowerCase()
  if (contentType && !contentType.startsWith("text/")) {
    return jsonResponse({ error: "Content-Type must be text/markdown" }, 415)
  }

  try {
    const limited = await checkRateLimit()
    if (limited) return limited

    let raw: string
    try {
      raw = await readBoundedText(req, MAX_ENVELOPE_BYTES)
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        return jsonResponse({ error: "Envelope exceeds the 200 KB limit" }, 413)
      }
      throw err
    }

    let env
    try {
      env = parseAfterglowEnvelope(raw)
    } catch (err) {
      if (err instanceof EnvelopeError) {
        return jsonResponse({ error: err.message }, 400)
      }
      throw err
    }

    const bodyHtml = await renderAfterglowBodyHtml(env.body_markdown)

    // Stored attachments are uploaded in a SECOND step (upload-urls → direct
    // PUT → confirm-attachments). At ingest time the bytes do not exist yet,
    // so NEVER persist an unuploaded `stored` attachment: that would leave a
    // 404 download in the DB and pollute getAfterglowStorageUsage() quota with
    // phantom bytes. Only persist `stored` attachments whose object ALREADY
    // exists in Storage (e.g. content-addressed reuse from an earlier upload);
    // the rest are written later by confirm-attachments after existence (and
    // real metadata size) verification. Pointer attachments need no upload.
    const persistableAttachments = []
    for (const att of env.attachments) {
      if (att.kind !== "stored") {
        persistableAttachments.push(att)
        continue
      }
      const path = attachmentStoragePath(att.sha256, att.name)
      if (await afterglowObjectExists(path)) {
        persistableAttachments.push(att)
      }
    }

    const fields = {
      title: env.title,
      kind: env.kind,
      summary: env.summary,
      hold_type: env.hold_type,
      hold_reason: env.hold_reason,
      project_slug: env.project_slug,
      project_name: env.project_name,
      project_remote: env.project_remote,
      git_version: env.git_version,
      git_commit: env.git_commit,
      git_branch: env.git_branch,
      git_dirty: env.git_dirty,
      crystallised_at: env.crystallised_at,
      harness: env.harness,
      prompt_ref: env.prompt_ref,
      tags: env.tags,
      body_markdown: env.body_markdown,
      body_html: bodyHtml,
      attachments: persistableAttachments,
      cover_name: env.cover_name,
      cover_poster_name: env.cover_poster_name,
      status: "pending" as const,
      dedupe_key: env.dedupe_key,
    }

    const existing = await findAfterglowEntriesByDedupeKey(env.dedupe_key)
    const pending = existing.find((e) => e.status === "pending")

    if (pending) {
      await updateAfterglowEntry(pending.id, {
        ...fields,
        updated_at: new Date().toISOString(),
      })
      await recordWrite("ingest")
      return jsonResponse(
        { id: pending.id, slug: pending.slug, status: "pending", updated: true },
        200,
      )
    }

    const base = sanitizeSlug(env.title) || `afterglow-${Date.now().toString(36)}`
    const slug = uniqueSlug(base, new Set(await getAfterglowSlugs()))

    const created = await createAfterglowEntry({
      slug,
      sort_order: 0,
      ...fields,
    })
    await recordWrite("ingest")
    return jsonResponse(
      { id: created.id, slug: created.slug, status: "pending", updated: false },
      201,
    )
  } catch {
    return jsonResponse({ error: "Ingest unavailable; retry later" }, 503)
  }
}
