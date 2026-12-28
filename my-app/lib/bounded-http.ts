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
