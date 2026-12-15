import { attachmentStoragePath } from "@/lib/afterglow/envelope"
import { createAfterglowDownloadUrl } from "@/lib/afterglow/storage"
import { getAfterglowEntryById } from "@/lib/db/afterglow"
import { getCurrentUser, isAdmin } from "@/lib/auth"

// 返景 attachment download — GET /api/afterglow/attachments/[entryId]/[name].
// Returns a 302 Redirect to a 300s Supabase signed URL (Vercel returns only
// headers — zero attachment bytes traverse the Function). Visibility:
//   - entry.status === 'published' → public
//   - otherwise → logged-in admin only (pending preview); everyone else 404.
// Pending entries are NEVER served to anonymous visitors.
export const runtime = "nodejs"

export async function GET(
  _req: Request,
  ctx: { params: Promise<{ entryId: string; name: string }> },
) {
  const { entryId, name } = await ctx.params

  try {
    const entry = await getAfterglowEntryById(entryId)
    if (!entry) return new Response("Not found", { status: 404 })

    if (entry.status !== "published") {
      const user = await getCurrentUser()
      if (!user || !isAdmin(user)) {
        return new Response("Not found", { status: 404 })
      }
    }

    const att = (entry.attachments ?? []).find((a) => a.name === name)
    if (!att) return new Response("Not found", { status: 404 })

    if (att.kind === "pointer") {
      if (att.external_url && att.external_url.startsWith("https://")) {
        return new Response(null, {
          status: 302,
          headers: { Location: att.external_url, "Cache-Control": "no-store" },
        })
      }
      return new Response("Not found", { status: 404 })
    }

    const path = attachmentStoragePath(att.sha256, att.name)
    const signedUrl = await createAfterglowDownloadUrl(path, 300)
    if (!signedUrl) return new Response("Not found", { status: 404 })

    return new Response(null, {
      status: 302,
      headers: {
        Location: signedUrl,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    })
  } catch {
    return new Response("Unavailable", { status: 503 })
  }
}
