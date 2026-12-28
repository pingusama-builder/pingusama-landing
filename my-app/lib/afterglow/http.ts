// 返景 HTTP helpers — share the bounded reader, keep credentials separate.
import { createHash, timingSafeEqual } from "node:crypto"
import { jsonResponse } from "@/lib/bounded-http"
import {
  countRecentAfterglowWrites,
  getAfterglowIngestKeyHash,
  recordAfterglowWrite,
} from "@/lib/db/afterglow"

export const INGEST_RATE_LIMIT_PER_HOUR = 30

export { BodyTooLargeError, jsonResponse, readBoundedText } from "@/lib/bounded-http"

export type IngestAuthResult =
  | { ok: true }
  | { ok: false; status: 401 | 503; error: string }

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex")
}

function hashEquals(provided: string, expectedHex: string): boolean {
  if (!/^[a-f0-9]{64}$/i.test(expectedHex)) return false
  const providedBuf = createHash("sha256").update(provided, "utf8").digest()
  const expectedBuf = Buffer.from(expectedHex, "hex")
  if (providedBuf.length !== expectedBuf.length) return false
  return timingSafeEqual(providedBuf, expectedBuf)
}

/** Bearer token verification for external ingest routes.
 *  Primary source: the active key hash generated in /admin/afterglow
 *  (Threadsave-style pairing flow — only sha256(plaintext) is stored in DB).
 *  Fallback: AFTERGLOW_INGEST_TOKEN env var (used when no DB key is active,
 *  e.g. local/tests). Fails closed (503) when neither source is configured.
 *  Comparisons hash both sides to 32-byte digests and use timingSafeEqual
 *  (avoids length-mismatch throws and timing leaks). */
export async function verifyIngestToken(req: Request): Promise<IngestAuthResult> {
  let dbHash: string | null = null
  try {
    dbHash = await getAfterglowIngestKeyHash()
  } catch {
    dbHash = null
  }
  const envToken = process.env.AFTERGLOW_INGEST_TOKEN?.trim() || ""
  if (!dbHash && !envToken) {
    return { ok: false, status: 503, error: "Ingest is not configured" }
  }
  const header = req.headers.get("authorization") ?? ""
  const match = /^Bearer\s+(.+)$/.exec(header)
  if (!match || !match[1].trim()) {
    return { ok: false, status: 401, error: "Unauthorized" }
  }
  const provided = match[1].trim()
  // An active DB key takes precedence over the env fallback.
  if (dbHash) {
    return hashEquals(provided, dbHash)
      ? { ok: true }
      : { ok: false, status: 401, error: "Unauthorized" }
  }
  return hashEquals(provided, sha256Hex(envToken))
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
