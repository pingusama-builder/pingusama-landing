import { z } from "zod"
import { createServiceClient } from "@/lib/supabase/server"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

// Public IDs exist only for approved copies. Never fall back to a private hero.
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const missing = () => new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } })
  if (!z.uuid().safeParse(id).success) return missing()
  try {
    const { data, error } = await createServiceClient().rpc("bench_tbr_cover", { p_id: id })
    if (error) throw new Error("unavailable")
    if (!data) return missing()
    const jpeg = Buffer.from(data, "base64")
    return new Response(new Uint8Array(jpeg), { headers: {
      "Content-Type": "image/jpeg", "Content-Length": String(jpeg.length),
      "Cache-Control": "public, max-age=300, s-maxage=3600",
      "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
    } })
  } catch {
    return new Response(null, { status: 503, headers: { "Cache-Control": "no-store" } })
  }
}
