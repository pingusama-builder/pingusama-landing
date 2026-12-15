// 返景 HTTP helpers — bounded streaming body reader + auth/rate helpers.
// Mirrors lib/chalk-sync.ts's stream-bounded `body()` reader against MAX_BYTES.
import { createHash, timingSafeEqual } from "node:crypto"
import {
  countRecentAfterglowWrites,
  recordAfterglowWrite,
} from "@/lib/db/afterglow"

export const INGEST_RATE_LIMIT_PER_HOUR = 30

export function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return Response.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  })
}

export class BodyTooLargeError extends Error {
  constructor() {
    super("Request body too large")
    this.name = "BodyTooLargeError"
  }
}

/** Read a request body as UTF-8 text, aborting immediately once `maxBytes`
 *  is exceeded. Throws BodyTooLargeError (the caller maps to HTTP 413). */
export async function readBoundedText(req: Request, maxBytes: number): Promise<string> {
  const reader = req.body?.getReader()
  if (!reader) return ""
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    if (!value) continue
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel()
      throw new BodyTooLargeError()
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString("utf8")
}

export type IngestAuthResult =
  | { ok: true }
  | { ok: false; status: 401 | 503; error: string }

/** Bearer token verification for external ingest routes.
 *  - Fails closed (503) when AFTERGLOW_INGEST_TOKEN is missing/empty.
 *  - Hashes both tokens to 32-byte digests and compares with timingSafeEqual
 *    (avoids length-mismatch throws and timing leaks). */
export function verifyIngestToken(req: Request): IngestAuthResult {
  const expected = process.env.AFTERGLOW_INGEST_TOKEN
  if (!expected || !expected.trim()) {
    return { ok: false, status: 503, error: "Ingest is not configured" }
  }
  const header = req.headers.get("authorization") ?? ""
  const match = /^Bearer\s+(.+)$/.exec(header)
  if (!match || !match[1].trim()) {
    return { ok: false, status: 401, error: "Unauthorized" }
  }
  const providedHash = createHash("sha256").update(match[1].trim(), "utf8").digest()
  const expectedHash = createHash("sha256").update(expected, "utf8").digest()
  if (providedHash.length !== expectedHash.length) {
    return { ok: false, status: 401, error: "Unauthorized" }
  }
  return timingSafeEqual(providedHash, expectedHash)
    ? { ok: true }
    : { ok: false, status: 401, error: "Unauthorized" }
}

/** DB-backed rate limit (30 write requests / hour). Returns a 429 Response
 *  when exceeded, or null when the request may proceed. The caller records
 *  the write via recordWrite() after the write succeeds. */
export async function checkRateLimit(): Promise<Response | null> {
  const since = new Date(Date.now() - 60 * 60 * 1000).toISOString()
  const count = await countRecentAfterglowWrites(since)
  if (count >= INGEST_RATE_LIMIT_PER_HOUR) {
    return jsonResponse(
      { error: "Rate limit exceeded (30 write requests / hour)" },
      429,
      { "Retry-After": "3600" },
    )
  }
  return null
}

export async function recordWrite(kind: string): Promise<void> {
  try {
    await recordAfterglowWrite(kind)
  } catch {
    // Rate-limit bookkeeping must never fail the write itself.
  }
}
