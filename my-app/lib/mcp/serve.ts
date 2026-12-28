import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
import { jsonResponse } from "@/lib/bounded-http"
import { trustedRequest, type proposalOAuth } from "@/lib/proposals/oauth"
import type { Sender } from "@/lib/proposals/schema"

export async function serveMcp(
  req: Request,
  { challenge, identifyBearer }: Pick<typeof proposalOAuth, "challenge" | "identifyBearer">,
  createServer: (sender: Sender) => McpServer,
): Promise<Response> {
  if (!trustedRequest(req)) return jsonResponse({ error: "forbidden" }, 403)
  try {
    const sender = await identifyBearer(req)
    if (!sender) return challenge()
    if (req.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } })
    // Stateless JSON responses let Vercel run any request on any instance.
    const server = createServer(sender)
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined, enableJsonResponse: true, maxRequestBodySize: 300 * 1024,
    })
    try {
      await server.connect(transport)
      const response = await transport.handleRequest(req)
      response.headers.set("Cache-Control", "private, no-store")
      response.headers.set("X-Content-Type-Options", "nosniff")
      return response
    } finally {
      await server.close()
    }
  } catch {
    return jsonResponse({ error: "temporarily_unavailable" }, 503)
  }
}
