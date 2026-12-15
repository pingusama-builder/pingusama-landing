// 返景 HTTP helpers — bounded streaming body reader + auth/rate helpers.
// Mirrors lib/chalk-sync.ts's stream-bounded `body()` reader against MAX_BYTES.
import { createHash, timingSafeEqual } from "node:crypto"
import {
  countRecentAfterglowWrites,
  getAfterglowIngestKeyHash,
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
