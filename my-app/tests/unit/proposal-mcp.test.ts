import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { type OAuthClientProvider, UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js"
import type { OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js"
import pkceChallenge from "pkce-challenge"
import {
  approveWindowPairing, chatgptRedirect, consentRedirect, currentClient, disconnectClient, exchangeToken,
  finishWindowPairing, issuer, pairingOrigin, parseConsent, registerClient, resource, scope, startWindowPairing,
} from "@/lib/proposals/oauth"
import { GET as authMetadata } from "@/app/.well-known/oauth-authorization-server/route"
import { GET as resourceMetadata } from "@/app/.well-known/oauth-protected-resource/mcp/route"
import { POST as mcp } from "@/app/mcp/route"
import { getProposal, listProposals, markOpened, reviewProposal, unreadCount } from "@/lib/proposals/store"
import { other, owner, proposalDb } from "../isolated/proposal-db"
import { rest } from "../isolated/proposal-rest"

let db: Awaited<ReturnType<typeof proposalDb>>
let clientInfo: { id: string; secret: string }
const fakeRest = "https://isolated.test"
const resetDb = async () => {
  await db.exec("TRUNCATE content_proposals, pingu_mcp_grants, pingu_mcp_clients, posts, tinker_entries")
  clientInfo = await registerClient(owner, chatgptRedirect)
}

beforeAll(async () => {
  db = await proposalDb()
  vi.stubEnv("PINGU_MCP_ORIGIN", "https://pingu.test")
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", fakeRest)
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "test-only")
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    if (new URL(req.url).origin !== fakeRest) throw new Error("network disabled")
    return rest(db, req)
  })
}, 30000)
afterAll(async () => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  await db?.close()
})

function token(params: Record<string, string>, extra: Record<string, string> = {}) {
  return exchangeToken(new Request(issuer() + "/oauth/token", {
    method: "POST",
    body: new URLSearchParams({ client_id: clientInfo.id, client_secret: clientInfo.secret, ...params }),
    headers: extra,
  }))
}

async function authorization() {
  const pair = await pkceChallenge()
  const request = {
    response_type: "code", client_id: clientInfo.id, redirect_uri: chatgptRedirect,
    scope, state: "state/=?&", resource: resource(), code_challenge: pair.code_challenge, code_challenge_method: "S256",
  }
  return { request, pair }
}

async function consent() {
  const { request, pair } = await authorization()
  const redirect = new URL(await consentRedirect(owner, request, true))
  const params = {
    grant_type: "authorization_code", code: redirect.searchParams.get("code")!,
    resource: resource(), code_verifier: pair.code_verifier, redirect_uri: chatgptRedirect,
  }
  return { request, params, redirect }
}

async function wire(input: string | URL | Request, init?: RequestInit) {
  const req = new Request(input, init)
  if (req.url === resource()) return mcp(req)
  if (req.url === issuer() + "/.well-known/oauth-protected-resource/mcp") return resourceMetadata()
  if (req.url === issuer() + "/.well-known/oauth-authorization-server") return authMetadata()
  if (req.url === issuer() + "/oauth/token") return exchangeToken(req)
  return new Response(null, { status: 404 })
}

function transport(provider: OAuthClientProvider) {
  return new StreamableHTTPClientTransport(new URL(resource()), { authProvider: provider, fetch: wire })
}

describe("Pingu OAuth and stateless MCP", () => {
  it("requires same-origin POSTs including a matching host for window pairing", () => {
    const headers = { host: new URL(issuer()).host, origin: issuer() }
    expect(pairingOrigin(new Headers(headers))).toBe(true)
    for (const change of [{ origin: "https://chatgpt.com" }, { origin: "" }, { host: "wrong.test" }]) {
      expect(pairingOrigin(new Headers({ ...headers, ...change }))).toBe(false)
    }
  })

  it("binds one approval to the original browser, client, PKCE challenge and OAuth request", async () => {
    await resetDb()
    const { request, pair } = await authorization()
    for (const change of [
      { client_id: other }, { redirect_uri: "https://chatgpt.com/connector/oauth/different" },
      { scope: "publish" }, { resource: "https://wrong.test/mcp" }, { code_challenge_method: "plain" },
    ]) expect(await startWindowPairing({ ...request, ...change })).toBeNull()
    const { code, proof } = (await startWindowPairing(request))!
    expect(code).toMatch(/^(?:[A-F0-9]{4}-){3}[A-F0-9]{4}$/)
    const snapshot = JSON.stringify((await db.query("SELECT * FROM pingu_mcp_grants")).rows)
    for (const value of [code.replaceAll("-", ""), proof, request.state, pair.code_challenge]) {
      expect(snapshot).not.toContain(value)
    }
    const finish = () => finishWindowPairing(request, proof, code)
    expect(await finish()).toBeNull()
    expect(await approveWindowPairing(other, clientInfo.id, code)).toBe(false)
    expect(await approveWindowPairing(owner, other, code)).toBe(false)
    expect(await approveWindowPairing(owner, clientInfo.id, "bad")).toBe(false)
    const second = (await startWindowPairing(request))!
    const approve = () => approveWindowPairing(owner, clientInfo.id, code.toLowerCase().replaceAll("-", " "))
    expect((await Promise.all([approve(), approve()])).sort()).toEqual([false, true])
    expect(await finishWindowPairing(request, undefined, code)).toBeNull()
    expect(await finishWindowPairing(request, second.proof, code)).toBeNull()
    expect(await finishWindowPairing(request, proof, second.code)).toBeNull()
    expect(await finishWindowPairing(request, second.proof, second.code)).toBeNull()
    for (const change of [
      { state: "new-state" }, { code_challenge: "x".repeat(43) }, { scope: undefined },
      { redirect_uri: "https://chatgpt.com/connector/oauth/other" }, { client_id: other },
    ]) expect(await finishWindowPairing({ ...request, ...change }, proof, code)).toBeNull()
    const params = {
      grant_type: "authorization_code", resource: resource(), redirect_uri: chatgptRedirect,
      code_verifier: pair.code_verifier, code: proof,
    }
    expect((await token(params)).status).toBe(400)
    const callbacks = (await Promise.all([finish(), finish()])).filter(Boolean)
    expect(callbacks).toHaveLength(1)
    const callback = new URL(callbacks[0]!)
    expect(callback.origin + callback.pathname).toBe(chatgptRedirect)
    expect(callback.searchParams.get("state")).toBe(request.state)
    expect(callback.searchParams.get("iss")).toBe(issuer())
    expect(await finish()).toBeNull()
    params.code = callback.searchParams.get("code")!
    expect((await token({ ...params, code_verifier: "B".repeat(64) })).status).toBe(400)
    expect((await token(params)).status).toBe(200)
    expect((await token(params)).status).toBe(400)
  })

  it("bounds outstanding attempts and invalidates pending and approved pairs on timeout or revocation", async () => {
    await resetDb()
    const { request } = await authorization()
    const begin = async () => (await startWindowPairing(request))!
    const waiting = await begin()
    const approved = await begin()
    expect(await approveWindowPairing(owner, clientInfo.id, approved.code)).toBe(true)
    for (let i = 2; i < 10; i++) expect(await begin()).toBeTruthy()
    expect(await begin()).toBeNull()
    await db.exec("UPDATE pingu_mcp_grants SET expires_at = now() - interval '1 second'")
    expect(await approveWindowPairing(owner, clientInfo.id, waiting.code)).toBe(false)
    expect(await finishWindowPairing(request, approved.proof, approved.code)).toBeNull()
    const last = await begin()
    expect((await db.query("SELECT id FROM pingu_mcp_grants")).rows).toHaveLength(1)
    expect(await approveWindowPairing(owner, clientInfo.id, last.code)).toBe(true)
    await disconnectClient(owner, clientInfo.id)
    expect(await finishWindowPairing(request, last.proof, last.code)).toBeNull()
    expect(await begin()).toBeNull()
  })

  it("only allows the paired owner, a registered ChatGPT callback and correct target and S256 proof", async () => {
    await resetDb()
    const { request, params, redirect } = await consent()
    expect(redirect.searchParams.get("state")).toBe(request.state)
    expect(redirect.searchParams.get("iss")).toBe(issuer())
    expect(new URL(await consentRedirect(owner, request, false)).searchParams.get("error")).toBe("access_denied")
    await expect(consentRedirect(other, request, true)).rejects.toThrow("invalid_consent")
    for (const changed of [
      { redirect_uri: "https://wrong.test" }, { redirect_uri: chatgptRedirect + "?bad" },
      { resource: "https://wrong.test/mcp" }, { scope: "publish" }, { code_challenge_method: "plain" },
      { client_id: [request.client_id, request.client_id] }, { state: "" },
    ]) expect(parseConsent({ ...request, ...changed })).toBeNull()
    expect((await token({ ...params, client_secret: "a".repeat(43) })).status).toBe(401)
    expect((await token({ ...params, scope: "admin" })).status).toBe(400)
    expect((await token({ ...params, resource: issuer() + "/other" })).status).toBe(400)
    expect((await token({ ...params, redirect_uri: "https://wrong.test" })).status).toBe(400)
    expect((await token({ ...params, code_verifier: "A".repeat(56) })).status).toBe(400)
    expect((await token(params, { origin: "https://wrong.test" })).status).toBe(403)
    const responses = await Promise.all([token(params), token(params)])
    expect(responses.map((r) => r.status).sort()).toEqual([200, 400])
    const first = await responses.find((r) => r.ok)!.json()
    expect(first.scope).toBe(scope)
    const dbData = JSON.stringify((await db.query("SELECT * FROM pingu_mcp_grants CROSS JOIN pingu_mcp_clients")).rows)
    for (const s of [clientInfo.secret, params.code, first.access_token, first.refresh_token]) expect(dbData).not.toContain(s)

    const check = (t: string) => mcp(new Request(resource(), { headers: { authorization: "Bearer " + t } }))
    expect((await check(first.access_token)).status).toBe(405)
    expect((await check(clientInfo.secret)).status).toBe(401)
    const refresh = { grant_type: "refresh_token", refresh_token: first.refresh_token, resource: resource() }
    const next = await (await token(refresh)).json()
    expect(next.refresh_token).toBeTruthy()
    expect((await token(refresh)).status).toBe(400)
    expect((await check(first.access_token)).status).toBe(401)
    expect((await check(next.access_token)).status).toBe(405)
    await db.query("UPDATE pingu_mcp_grants SET access_until = now() - interval '1 second'")
    expect((await check(next.access_token)).status).toBe(401)
    await db.query("UPDATE pingu_mcp_grants SET expires_at = now() - interval '1 second'")
    expect((await token({ ...refresh, refresh_token: next.refresh_token })).status).toBe(400)
  })

  it("connects the official client through discovery, authorization, submission, private review and revocation", async () => {
    await resetDb()
    let location: URL | undefined
    let verifier = ""
    let tokens: OAuthTokens | undefined
    const provider: OAuthClientProvider = {
      redirectUrl: chatgptRedirect,
      clientMetadata: { redirect_uris: [chatgptRedirect], scope, token_endpoint_auth_method: "client_secret_basic" },
      clientInformation: () => ({ client_id: clientInfo.id, client_secret: clientInfo.secret, issuer: issuer() }),
      tokens: () => tokens,
      saveTokens: (value) => { tokens = value },
      state: () => "test-state",
      redirectToAuthorization: (value) => { location = value },
      saveCodeVerifier: (value) => { verifier = value },
      codeVerifier: () => verifier,
    }
    const first = transport(provider)
    const connecting = new Client({ name: "test", version: "1" })
    await expect(connecting.connect(first)).rejects.toBeInstanceOf(UnauthorizedError)
    expect(location?.pathname).toBe("/oauth/authorize")
    const callback = new URL(await consentRedirect(owner, Object.fromEntries(location!.searchParams), true))
    await first.finishAuth(callback.searchParams.get("code")!)
    expect(tokens?.scope).toBe(scope)
    const client = new Client({ name: "test", version: "1" })
    await client.connect(transport(provider))
    try {
      const { tools } = await client.listTools()
      expect(tools.map((t) => t.name).sort()).toEqual(["get_proposal_status", "list_published_content", "propose_blog", "propose_tbr", "propose_tinker"])
      for (const tool of tools) {
        expect(tool.annotations?.readOnlyHint).toBe(!tool.name.startsWith("propose_"))
        expect(tool._meta?.securitySchemes).toEqual([{ type: "oauth2", scopes: [scope] }])
        expect(tool.inputSchema.additionalProperties).toBe(false)
      }
      const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args })
      const draft = { title: "短文", content_markdown: "# 第一版\n\n**文字**", source: "PRIVATE", private_note: "SECRET", request_id: "test-blog" }
      for (const invalid of [
        { status: "published" }, { owner_id: other }, { title: " " }, { content_html: "<img>" },
        { content_markdown: "---\nstatus: published\n---\ninjected" }, { content_markdown: "![no](https://invalid.test/track)" },
      ]) expect((await call("propose_blog", { ...draft, ...invalid })).isError).toBe(true)
      const lamp = { topic: "小燈", prompt: "新的問題", source: "PRIVATE" }
      expect((await call("propose_tinker", { ...lamp, public_source: "SECRET" })).isError).toBe(true)
      const blog = await call("propose_blog", draft)
      expect(blog.structuredContent).toMatchObject({ status: "pending", kind: "blog" })
      const id = (blog.structuredContent as { proposal_id: string }).proposal_id
      const firstLamp = await call("propose_tinker", lamp)
      expect(firstLamp.structuredContent).toMatchObject({ status: "pending", kind: "tinker" })
      expect((await call("propose_tinker", lamp)).structuredContent).toEqual(firstLamp.structuredContent)
      expect((await call("propose_blog", { ...draft, title: "conflicting" })).isError).toBe(true)
      expect(await unreadCount(owner)).toBe(2)
      expect(await unreadCount(other)).toBe(0)
      expect((await listProposals(owner, "pending", 1)).count).toBe(2)
      expect(await getProposal(other, id)).toBeNull()
      const read = await getProposal(owner, id)
      expect(read?.private_note).toBe("SECRET")
      expect(JSON.stringify(await call("get_proposal_status", { proposal_id: id }))).not.toMatch(/SECRET|PRIVATE|第一版/)
      expect((await call("list_published_content", { kind: "blog" })).structuredContent).toMatchObject({ items: [] })
      await markOpened(owner, id)
      await markOpened(owner, id)
      expect(await unreadCount(owner)).toBe(1)
      expect((await reviewProposal(owner, { id, revision: 1, action: "save", edit: { title: "新題", content_markdown: "**定稿**" } })).status).toBe("pending")
      expect((await call("propose_blog", draft)).structuredContent).toEqual(blog.structuredContent)
      expect((await getProposal(owner, id))?.label).toBe("新題")
      const published = await reviewProposal(owner, { id, revision: 2, action: "publish" })
      expect(published.status).toBe("published")
      const list = await call("list_published_content", { kind: "blog" })
      expect(list.structuredContent).toMatchObject({ items: [{ title: "新題", slug: published.slug }] })
      expect(JSON.stringify(list)).not.toMatch(/定稿|PRIVATE|SECRET/)
      expect((await call("get_proposal_status", { proposal_id: id })).structuredContent).toMatchObject({ status: "published" })
      const bearer = "Bearer " + tokens!.access_token
      await disconnectClient(other, clientInfo.id)
      expect(await currentClient(owner)).not.toBeNull()
      await disconnectClient(owner, clientInfo.id)
      expect((await mcp(new Request(resource(), { headers: { authorization: bearer } }))).status).toBe(401)
      expect(await currentClient(owner)).toBeNull()
      expect((await getProposal(owner, id))?.status).toBe("published")
    } finally {
      await client.close()
    }
  }, 30000)

  it("rejects a wrong origin, huge bodies, expired codes and demoted owners", async () => {
    await resetDb()
    const expired = await consent()
    await db.query("UPDATE pingu_mcp_grants SET expires_at = now() - interval '1 minute'")
    expect((await token(expired.params)).status).toBe(400)
    const valid = await consent()
    const grant = await (await token(valid.params)).json()
    const headers = {
      authorization: "Bearer " + grant.access_token, accept: "application/json, text/event-stream", "content-type": "application/json",
    }
    const send = (body: string, extra = {}) => mcp(new Request(resource(), { method: "POST", headers: { ...headers, ...extra }, body }))
    expect((await send("{}", { origin: "https://wrong.test" })).status).toBe(403)
    expect((await send("x".repeat(301 * 1024))).status).toBe(413)
    expect((await token({ code: "x".repeat(17000) })).status).toBe(413)
    await db.query("UPDATE auth.users SET raw_app_meta_data = '{}' WHERE id = $1", [owner])
    expect((await send("{}")).status).toBe(401)
    expect((await send("{}")).headers.get("WWW-Authenticate")).toContain("/.well-known/oauth-protected-resource/mcp")
  })
})
