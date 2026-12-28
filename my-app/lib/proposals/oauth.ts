import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { generateChallenge } from "pkce-challenge"
import { z } from "zod"
import { BodyTooLargeError, jsonResponse, readBoundedText } from "@/lib/bounded-http"
import { createServiceClient } from "@/lib/supabase/server"
import { checkDb } from "./store"
import type { Sender } from "./schema"

// Pre-registered confidential client. Only opaque, single-resource credentials
// leave Pingu. A Supabase session is used solely on the human consent screen.
export const scope = "pingu.proposals"
export const chatgptRedirect = "https://chatgpt.com/connector_platform_oauth_redirect"
const redirectSchema = z.union([
  z.literal(chatgptRedirect),
  z.string().regex(/^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]{1,160}$/),
])
const clientId = z.uuid()
const opaque = /^[A-Za-z0-9_-]{43}$/
const hash = (value: string) => createHash("sha256").update(value).digest("hex")
const secret = () => randomBytes(32).toString("base64url")
const expires = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString()
const accessSeconds = 3600

export function issuer() {
  const url = new URL(process.env.PINGU_MCP_ORIGIN || "https://pingu-tinkering.vercel.app")
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  if (url.href !== url.origin + "/" || (url.protocol !== "https:" && !(loopback && url.protocol === "http:"))) {
    throw new Error("Invalid PINGU_MCP_ORIGIN")
  }
  return url.origin
}

export const resource = () => issuer() + "/mcp"

export function trustedRequest(req: Request) {
  const origin = req.headers.get("origin")
  const host = req.headers.get("host") ?? new URL(req.url).host
  return host === new URL(issuer()).host && (!origin || origin === issuer() || origin === "https://chatgpt.com")
}

export function protectedMetadata() {
  return {
    resource: resource(), authorization_servers: [issuer()],
    scopes_supported: [scope], bearer_methods_supported: ["header"],
    resource_name: "Pingu · 私人待批箱",
  }
}

export function authorizationMetadata() {
  return {
    issuer: issuer(),
    authorization_endpoint: issuer() + "/oauth/authorize",
    token_endpoint: issuer() + "/oauth/token",
    token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
    response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"], scopes_supported: [scope],
    authorization_response_iss_parameter_supported: true,
  }
}

export function challenge() {
  return jsonResponse({ error: "unauthorized" }, 401, {
    "WWW-Authenticate": 'Bearer resource_metadata="' + issuer() + '/.well-known/oauth-protected-resource/mcp", scope="' + scope + '"',
  })
}

export type ClientInfo = { id: string; redirect_uri: string; created_at: string }
export async function currentClient(ownerId: string): Promise<ClientInfo | null> {
  const { data, error } = await createServiceClient().from("pingu_mcp_clients")
    .select("id,redirect_uri,created_at").eq("owner_id", ownerId).maybeSingle()
  checkDb(error)
  return data
}

export async function registerClient(ownerId: string, redirectUri: string) {
  const redirect = redirectSchema.parse(redirectUri)
  const plaintext = secret()
  const { data, error } = await createServiceClient().from("pingu_mcp_clients")
    .insert({ owner_id: ownerId, secret_hash: hash(plaintext), redirect_uri: redirect })
    .select("id").single()
  checkDb(error)
  if (!data) throw new Error("missing_client")
  return { id: data.id as string, secret: plaintext }
}

export async function disconnectClient(ownerId: string, id: string) {
  const { error } = await createServiceClient().from("pingu_mcp_clients")
    .delete().eq("owner_id", ownerId).eq("id", clientId.parse(id))
  checkDb(error)
}

const authRequest = z.object({
  client_id: clientId,
  response_type: z.literal("code"),
  redirect_uri: redirectSchema,
  resource: z.string(),
  scope: z.literal(scope).optional(),
  state: z.string().min(1).max(2048),
  code_challenge: z.string().regex(opaque),
  code_challenge_method: z.literal("S256"),
})
export type Consent = z.infer<typeof authRequest>

export function parseConsent(value: unknown): Consent | null {
  const result = authRequest.safeParse(value)
  return result.success && result.data.resource === resource() ? result.data : null
}

export async function matchingClient(ownerId: string, request: Consent) {
  const client = await currentClient(ownerId)
  return !!client && client.id === request.client_id && client.redirect_uri === request.redirect_uri
}

// Revalidate on POST as well as on the GET showing the consent screen.
// A failed check must never redirect to a caller-supplied URL.
export async function consentRedirect(ownerId: string, value: unknown, allow: boolean) {
  const request = parseConsent(value)
  if (!request || !(await matchingClient(ownerId, request))) throw new Error("invalid_consent")
  const url = new URL(request.redirect_uri)
  url.searchParams.set("state", request.state)
  url.searchParams.set("iss", issuer())
  if (!allow) {
    url.searchParams.set("error", "access_denied")
    return url.href
  }
  const code = secret()
  const db = createServiceClient()
  const { error: cleanupError } = await db.from("pingu_mcp_grants").delete()
    .eq("client_id", request.client_id).lt("expires_at", expires(0))
  checkDb(cleanupError)
  const { error } = await db.from("pingu_mcp_grants").insert({
    client_id: request.client_id, code_hash: hash(code), challenge: request.code_challenge,
    resource: request.resource, scope, expires_at: expires(300),
  })
  checkDb(error)
  url.searchParams.set("code", code)
  return url.href
}

export async function identifyBearer(req: Request): Promise<Sender | null> {
  const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(req.headers.get("authorization") ?? "")
  if (!bearer) return null
  const { data, error } = await createServiceClient().rpc("pingu_mcp_identity", {
    p_hash: hash(bearer[1]), p_resource: resource(),
  })
  checkDb(error)
  return data as Sender | null
}

async function authenticateClient(req: Request, form: URLSearchParams) {
  const auth = req.headers.get("authorization")
  let id = form.get("client_id")
  let password = form.get("client_secret")
  if (auth !== null) {
    if (!/^Basic [A-Za-z0-9+/]+=*$/i.test(auth) || password !== null) return null
    const [basicId, basicSecret, ...extra] = Buffer.from(auth.slice(6), "base64").toString().split(":")
    if (extra.length || (id && id !== basicId)) return null
    id = basicId
    password = basicSecret
  }
  if (!clientId.safeParse(id).success || !password || !opaque.test(password)) return null
  const { data, error } = await createServiceClient().from("pingu_mcp_clients")
    .select("id,secret_hash,redirect_uri").eq("id", id).maybeSingle()
  checkDb(error)
  if (!data || !timingSafeEqual(Buffer.from(data.secret_hash, "hex"), Buffer.from(hash(password), "hex"))) return null
  return data
}

export async function exchangeToken(req: Request) {
  const fail = (error: string, status = 400) => jsonResponse({ error }, status)
  if (!trustedRequest(req)) return fail("invalid_request", 403)
  if (req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/x-www-form-urlencoded") {
    return fail("invalid_request", 415)
  }
  try {
    const form = new URLSearchParams(await readBoundedText(req, 16384))
    if (new Set(form.keys()).size !== form.size) return fail("invalid_request")
    const client = await authenticateClient(req, form)
    if (!client) return jsonResponse({ error: "invalid_client" }, 401, { "WWW-Authenticate": 'Basic realm="Pingu"' })
    const grant = form.get("grant_type")
    if (grant !== "authorization_code" && grant !== "refresh_token") return fail("unsupported_grant_type")
    if (form.has("scope") && form.get("scope") !== scope) return fail("invalid_scope")
    if ((grant === "authorization_code" || form.has("resource")) && form.get("resource") !== resource()) {
      return fail("invalid_target")
    }
    const access = secret()
    const refresh = secret()
    // One compare-and-swap consumes the code or refresh token. Parallel
    // redemptions cannot both succeed. Original grant lifetimes are bounded.
    let update = createServiceClient().from("pingu_mcp_grants").update({
      code_hash: null, challenge: null, access_hash: hash(access), refresh_hash: hash(refresh),
      access_until: expires(accessSeconds),
      ...(grant === "authorization_code" ? { expires_at: expires(90 * 86400) } : {}),
    }).eq("client_id", client.id).eq("scope", scope).eq("resource", resource()).gt("expires_at", expires(0))
    if (grant === "authorization_code") {
      const code = form.get("code") ?? ""
      const verifier = form.get("code_verifier") ?? ""
      if (!opaque.test(code) || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)
          || form.get("redirect_uri") !== client.redirect_uri) return fail("invalid_grant")
      update = update.eq("code_hash", hash(code)).eq("challenge", await generateChallenge(verifier))
    } else {
      const token = form.get("refresh_token") ?? ""
      if (!opaque.test(token)) return fail("invalid_grant")
      update = update.eq("refresh_hash", hash(token))
    }
    const { data, error } = await update.select("id,expires_at").maybeSingle()
    checkDb(error)
    if (!data) return fail("invalid_grant")
    const remaining = Math.floor((Date.parse(data.expires_at) - Date.now()) / 1000)
    return jsonResponse({
      access_token: access, token_type: "Bearer", scope, expires_in: Math.min(accessSeconds, remaining),
      refresh_token: refresh,
    }, 200, { Pragma: "no-cache" })
  } catch (error) {
    return error instanceof BodyTooLargeError ? fail("invalid_request", 413) : fail("temporarily_unavailable", 503)
  }
}
