import { get } from "node:https"
import type { IncomingMessage } from "node:http"
import sharp from "sharp"
import { z } from "zod"
import { activeArchive, archiveCode, isImageOrigin, rootImages } from "./threadsave-reader"
import type { Snapshot } from "./threadsave-sync"

export const imageInput = z.strictObject({
  archive_code: archiveCode,
  image_index: z.number().int().min(1).max(50).optional()
    .describe("One-based position among original-post images. Defaults to the first (hero) image."),
})
const maxBytes = 6 * 1024 * 1024

// A direct HTTPS GET has no cookie jar, referer or automatic redirects. Keep
// the signed URL out of the Next fetch cache, errors and the MCP result.
function openImage(url: URL) {
  return new Promise<IncomingMessage>((resolve, reject) => {
    get(url, { signal: AbortSignal.timeout(7000), headers: { accept: "image/jpeg,image/png,image/webp" } },
      resolve).once("error", reject)
  })
}

function imageSignature(data: Buffer, type: string) {
  switch (type) {
    case "image/jpeg": return data[0] === 255 && data[1] === 216 && data[2] === 255
    case "image/png": return data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))
    case "image/webp": return data.toString("ascii", 0, 4) === "RIFF" && data.toString("ascii", 8, 12) === "WEBP"
    default: return false
  }
}

export async function readImage(snapshot: Snapshot, input: z.infer<typeof imageInput>, loadHero?: () => Promise<Buffer | null>) {
  const { archive_code, image_index = 1 } = input
  const archive = activeArchive(snapshot, archive_code)
  if (!archive) return { error: "not_found" }
  const media = rootImages(archive)[image_index - 1]
  const ref = { archive_code, image_index }
  if (!media) return { ...ref, status: "no_saved_image" }
  if (image_index === 1 && loadHero) {
    // A stale handle, deletion or database outage is not permission to
    // request a previously saved URL. Only fall back on a known cache miss.
    const jpeg = await loadHero()
    return jpeg ? { ...ref, status: "image_attached", source: "synced_thumbnail", jpeg }
      : { ...ref, status: "image_unavailable", hint: "Refresh the saved post and retry." }
  }
  const url = new URL(media.url)
  if (!isImageOrigin(url)) return { ...ref, status: "unsupported_origin" }
  let res: IncomingMessage | undefined
  try {
    res = await openImage(url)
    if (res.statusCode !== 200) {
      return { ...ref, status: "image_unavailable", http_status: res.statusCode,
        hint: "No image was received. Saved links can expire. Do not infer image contents from text." }
    }
    const mime = res.headers["content-type"]?.split(";")[0].trim().toLowerCase() ?? ""
    if (!["image/jpeg", "image/png", "image/webp"].includes(mime)) return { ...ref, status: "unsupported_image" }
    if (Number(res.headers["content-length"]) > maxBytes) return { ...ref, status: "image_too_large" }
    let size = 0
    const chunks: Buffer[] = []
    for await (const chunk of res) {
      size += chunk.length
      if (size > maxBytes) return { ...ref, status: "image_too_large" }
      chunks.push(chunk)
    }
    const data = Buffer.concat(chunks)
    if (!imageSignature(data, mime)) return { ...ref, status: "unsupported_image" }
    // Re-encode a bounded first frame and strip metadata before sharing it.
    const jpeg = await sharp(data, { limitInputPixels: 20_000_000, failOn: "error" })
      .rotate().resize(1280, 1280, { fit: "inside", withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer()
    return { ...ref, status: "image_attached", source: "original_cdn", jpeg }
  } catch {
    return { ...ref, status: "image_unavailable" }
  } finally {
    res?.destroy()
  }
}
