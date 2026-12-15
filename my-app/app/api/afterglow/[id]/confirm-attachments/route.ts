import {
  EnvelopeError,
  attachmentStoragePath,
  validateAttachmentList,
} from "@/lib/afterglow/envelope"
import {
  checkRateLimit,
  jsonResponse,
  readBoundedText,
  recordWrite,
  verifyIngestToken,
} from "@/lib/afterglow/http"
import { afterglowObjectExists } from "@/lib/afterglow/storage"
import {
  getAfterglowEntryById,
  updateAfterglowEntry,
} from "@/lib/db/afterglow"

// 返景 two-step direct upload, step 2 — POST /api/afterglow/[id]/confirm-attachments.
// After the skill PUTs the bytes straight to Supabase, it confirms the final
// attachment metadata here. For every `stored` attachment we verify the object
// actually exists at by-hash/<sha256>/<safe_name> before writing attachments
// into the entry's JSONB. Pending entries only.
export const runtime = "nodejs"

const MAX_CONFIRM_REQUEST_BYTES = 64 * 1024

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

    for (const att of attachments) {
      if (att.kind !== "stored") continue
      const path = attachmentStoragePath(att.sha256, att.name)
      const exists = await afterglowObjectExists(path)
      if (!exists) {
        return jsonResponse(
          { error: `Attachment "${att.name}" was not uploaded to storage` },
          400,
        )
      }
    }

    await updateAfterglowEntry(id, {
      attachments,
      updated_at: new Date().toISOString(),
    })
    await recordWrite("confirm-attachments")
    return jsonResponse({ ok: true, attachments }, 200)
  } catch {
    return jsonResponse({ error: "Confirm failed; retry later" }, 503)
  }
}
