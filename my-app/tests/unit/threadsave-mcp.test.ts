import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { Readable } from "node:stream"
import sharp from "sharp"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { type OAuthClientProvider, UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js"
import type { OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js"
import pkceChallenge from "pkce-challenge"
import { GET as libraryMetadata } from "@/app/.well-known/oauth-protected-resource/threadsave/mcp/route"
import { GET as serverMetadata } from "@/app/.well-known/oauth-authorization-server/threadsave/route"
import { POST as exchange } from "@/app/threadsave/oauth/token/route"
import { POST as library } from "@/app/threadsave/mcp/route"
import { PUT as putHero } from "@/app/api/threadsave-sync/hero/[archiveCode]/route"
import { digest } from "@/lib/threadsave-sync"
import { POST as proposals } from "@/app/mcp/route"
import { chatgptRedirect, proposalOAuth, threadsaveOAuth as oauth, issuer } from "@/lib/proposals/oauth"
import { other, owner, proposalDb } from "../isolated/proposal-db"
import { rest } from "../isolated/proposal-rest"
import { snapshot } from "../fixtures/threadsave"

type Download = (url: URL, options: unknown, reply: (res: Readable) => void) => Readable
const cdn = vi.hoisted(() => vi.fn<Download>(() => { throw Error("Live image requests disabled") }))
vi.mock("node:https", async original => ({ ...await original<typeof import("node:https")>(), get: cdn }))

function serveImage(statusCode: number, mime: string, chunks: Buffer[], length?: number) {
  cdn.mockImplementationOnce((_url, _opts, reply) => {
    const body = Object.assign(Readable.from(chunks), {
      statusCode, headers: { "content-type": mime, "content-length": length, location: "https://elsewhere.test/" },
    })
    reply(body)
    return body
  })
}

const origin = "https://pingu.test"
const fakeRest = "https://fake-library.test"
let db: Awaited<ReturnType<typeof proposalDb>>
let client: { id: string; secret: string }
const libraryUrl = origin + "/threadsave/mcp"
const tokenUrl = origin + "/threadsave/oauth/token"

beforeAll(async () => {
  db = await proposalDb()
  vi.stubEnv("PINGU_MCP_ORIGIN", origin)
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", fakeRest)
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "local-fixture-only")
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const r = new Request(input, init)
    if (new URL(r.url).origin !== fakeRest) throw Error("Network disabled")
    return rest(db, r)
  })
}, 60000)

beforeEach(async () => {
  await db.exec("TRUNCATE threadsave_heroes, threadsave_mcp_clients, threadsave_mcp_grants, pingu_mcp_clients, pingu_mcp_grants")
  await db.query("UPDATE public.threadsave_archive SET payload = $1, accepted_at = now() WHERE id=1", [JSON.stringify(snapshot())])
  client = await oauth.registerClient(owner, chatgptRedirect)
})

afterAll(async () => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  await db?.close()
})

async function wire(input: string | URL | Request, init?: RequestInit) {
  const req = new Request(input, init)
  switch (req.url) {
    case libraryUrl: return library(req)
    case origin + "/.well-known/oauth-protected-resource/threadsave/mcp": return libraryMetadata()
    case origin + "/.well-known/oauth-authorization-server/threadsave": return serverMetadata()
    case tokenUrl: return exchange(req)
    default: throw Error("Unexpected discovery endpoint: " + new URL(req.url).pathname)
  }
}

function tokenRequest(fields: Record<string, string>, credentials = client) {
  return new Request(tokenUrl, { method: "POST", body: new URLSearchParams({
    client_id: credentials.id, client_secret: credentials.secret, resource: libraryUrl, ...fields,
  }) })
}

const check = (access: string, url = libraryUrl) => new Request(url, { headers: { authorization: "Bearer " + access } })

describe("isolated Threadsave OAuth and MCP", () => {
  it("discovers the scoped issuer and uses separate browser consent to read the private library", async () => {
    const challenge = await library(new Request(libraryUrl))
    expect(challenge.status).toBe(401)
    expect(challenge.headers.get("www-authenticate")).toContain('/.well-known/oauth-protected-resource/threadsave/mcp"')
    expect(await libraryMetadata().json()).toMatchObject({ resource: libraryUrl, scopes_supported: ["threadsave.read"] })
    expect(await serverMetadata().json()).toMatchObject({ issuer: origin + "/threadsave", token_endpoint: tokenUrl })

    let location: URL | undefined, tokens: OAuthTokens | undefined
    let verifier = ""
    const provider: OAuthClientProvider = {
      redirectUrl: chatgptRedirect, clientMetadata: { redirect_uris: [chatgptRedirect], scope: oauth.scope,
        token_endpoint_auth_method: "client_secret_basic" },
      clientInformation: () => ({ client_id: client.id, client_secret: client.secret, issuer: origin + "/threadsave" }),
      tokens: () => tokens, saveTokens: value => { tokens = value }, state: () => "library-state",
      redirectToAuthorization: value => { location = value },
      saveCodeVerifier: value => { verifier = value }, codeVerifier: () => verifier,
    }
    const transport = () => new StreamableHTTPClientTransport(new URL(libraryUrl), { authProvider: provider, fetch: wire })
    const first = transport()
    await expect(new Client({ name: "reader", version: "1" }).connect(first)).rejects.toBeInstanceOf(UnauthorizedError)
    expect(location?.pathname).toBe("/oauth/authorize")
    const request = Object.fromEntries(location!.searchParams)
    expect(request).toMatchObject({ resource: libraryUrl, scope: oauth.scope })
    expect(proposalOAuth.parseConsent(request)).toBeNull()
    expect(oauth.parseConsent({ ...request, scope: proposalOAuth.scope })).toBeNull()
    expect(oauth.parseConsent({ ...request, resource: proposalOAuth.resource() })).toBeNull()
    const { code, proof } = (await oauth.startWindowPairing(request))!
    expect(await proposalOAuth.approveWindowPairing(owner, client.id, code)).toBe(false)
    expect(await oauth.approveWindowPairing(other, client.id, code)).toBe(false)
    expect(await oauth.approveWindowPairing(owner, client.id, code)).toBe(true)
    expect(await oauth.finishWindowPairing(request, "x".repeat(43), code)).toBeNull()
    const callback = new URL((await oauth.finishWindowPairing(request, proof, code))!)
    expect(callback.searchParams.get("state")).toBe("library-state")
    expect(callback.searchParams.get("iss")).toBe(issuer() + "/threadsave")
    await first.finishAuth(callback.searchParams.get("code")!)
    expect(tokens?.scope).toBe("threadsave.read")
    const sdk = new Client({ name: "reader", version: "1" })
    await sdk.connect(transport())
    try {
      const { tools } = await sdk.listTools()
      expect(tools.map(t => t.name).sort()).toEqual([
        "get_threadsave_image", "get_threadsave_post", "list_threadsave_categories", "search_threadsave",
      ])
      for (const t of tools) {
        expect(t.annotations?.readOnlyHint).toBe(true)
        expect(t.annotations?.openWorldHint).toBe(t.name === "get_threadsave_image")
        expect(t._meta?.securitySchemes).toEqual([{ type: "oauth2", scopes: ["threadsave.read"] }])
        expect(t.inputSchema.additionalProperties).toBe(false)
      }
      const call = (name: string, args: Record<string, unknown> = {}) => sdk.callTool({ name, arguments: args })
      expect((await call("list_threadsave_categories")).structuredContent).toMatchObject({ total: 3 })
      const result = await call("search_threadsave", { category: "學習 📚" })
      expect(result.structuredContent).toMatchObject({ total: 1, items: [{ archive_code: "ROOT123", image_links: 1 }] })
      const detail = await call("get_threadsave_post", { archive_code: "ROOT123" })
      expect(detail.structuredContent).toMatchObject({ author: "alice", items: [{ text: expect.stringContaining("原文") }] })
      for (const hidden of ["私人筆記", "phone-one", "cdninstagram", "captureNote", "原分享", client.secret]) {
        expect(JSON.stringify([result, detail])).not.toContain(hidden)
      }
      expect((await call("search_threadsave", { query: "私人筆記" })).structuredContent).toMatchObject({ total: 0 })
      const image = (args = {}) => call("get_threadsave_image", { archive_code: "ROOT123", ...args })
      expect((await image({ url: "https://elsewhere.test" })).isError).toBe(true)
      expect((await image({ image_index: 0 })).isError).toBe(true)
      expect((await image({ image_index: 2 })).structuredContent).toMatchObject({ status: "no_saved_image" })
      expect(cdn).not.toHaveBeenCalled()
      const png = await sharp({ create: { width: 1600, height: 800, channels: 3, background: "#4735ab" } })
        .withExif({ IFD0: { Artist: "PRIVATE" } }).png().toBuffer()
      serveImage(200, "image/png", [png.subarray(0, 10), png.subarray(10)])
      const viewed = await image()
      expect(cdn).toHaveBeenCalledTimes(1)
      expect(cdn).toHaveBeenCalledWith(new URL("https://s.cdninstagram.com/a.jpg?x=1"),
        { signal: expect.any(AbortSignal), headers: { accept: "image/jpeg,image/png,image/webp" } }, expect.any(Function))
      expect(viewed.structuredContent).toMatchObject({ status: "image_attached", image_index: 1 })
      const photo = (viewed.content as { type: string; mimeType?: string; data?: string }[])[1]
      expect(photo).toMatchObject({ type: "image", mimeType: "image/jpeg" })
      const details = await sharp(Buffer.from(photo.data!, "base64")).metadata()
      expect(details).toMatchObject({ format: "jpeg", width: 1280, height: 640 })
      expect(details.exif).toBeUndefined()
      expect(JSON.stringify(viewed.structuredContent)).not.toContain("jpeg")
      expect(JSON.stringify(viewed)).not.toMatch(/cdninstagram|PRIVATE|phone-one|原分享/)
      for (const code of [302, 403, 404]) {
        serveImage(code, "text/plain", [Buffer.from("Expired PRIVATE")])
        const denied = await image()
        expect(denied.structuredContent).toMatchObject({ status: "image_unavailable", http_status: code })
        expect(denied.content).toHaveLength(1)
        expect(JSON.stringify(denied)).not.toMatch(/PRIVATE|elsewhere|cdninstagram/)
      }
      expect(cdn).toHaveBeenCalledTimes(4)
      serveImage(200, "image/jpeg", [Buffer.from("<svg/>")])
      expect((await image()).structuredContent).toMatchObject({ status: "unsupported_image" })
      serveImage(200, "image/svg+xml", [Buffer.from("<svg/>")])
      expect((await image()).structuredContent).toMatchObject({ status: "unsupported_image" })
      serveImage(200, "image/png", [], 9_000_000)
      expect((await image()).structuredContent).toMatchObject({ status: "image_too_large" })
      serveImage(200, "image/png", [Buffer.alloc(4_000_000), Buffer.alloc(3_000_000)])
      expect((await image()).structuredContent).toMatchObject({ status: "image_too_large" })
      expect((await image()).structuredContent).toMatchObject({ status: "image_unavailable" })
      // A real phone-shaped PUT should reach this same OAuth client as an
      // image block, even when the original URL expired. No CDN or URL leak.
      const saved = snapshot()
      saved.archives[0].posts[0].media[0].url = "https://s.cdninstagram.com/a.jpg?oe=00000001&secret=PRIVATE"
      saved.archives[0].posts[0].media.push({ kind: "image", url: "https://s.cdninstagram.com/b.jpg" })
      const phone = "b".repeat(64)
      await db.query("UPDATE threadsave_archive SET key_hash=$1, device_id=$2, revision=1, payload=$3 WHERE id=1",
        [digest(phone), saved.device_id, JSON.stringify(saved)])
      const thumb = await sharp(png).resize(512).jpeg().toBuffer()
      const put = await putHero(new Request(origin + "/api/threadsave-sync/hero/ROOT123", {
        method: "PUT", body: new Uint8Array(thumb), headers: {
          "Authorization": "Bearer " + phone, "Content-Type": "image/jpeg", "X-Content-SHA256": digest(thumb),
          "X-Threadsave-Revision": "1", "X-Threadsave-Device": saved.device_id,
        },
      }), { params: Promise.resolve({ archiveCode: "ROOT123" }) })
      expect(put.status).toBe(200)
      cdn.mockClear()
      const matches = await call("search_threadsave")
      const savedPost = await call("get_threadsave_post", { archive_code: "ROOT123" })
      expect(matches.structuredContent).toMatchObject({ items: [{ hero_image: "synced_thumbnail", image_links: 2 }] })
      expect(savedPost.structuredContent).toMatchObject({ hero_image: "synced_thumbnail" })
      const synced = await image()
      expect(synced.structuredContent).toMatchObject({ status: "image_attached", source: "synced_thumbnail" })
      expect(synced.content).toEqual([expect.objectContaining({ type: "text" }),
        { type: "image", mimeType: "image/jpeg", data: thumb.toString("base64") }])
      expect(JSON.stringify([matches, savedPost, synced.structuredContent])).not.toMatch(/PRIVATE|cdninstagram|versions|jpeg|sha256|used_bytes/)
      expect(cdn).not.toHaveBeenCalled()
      await db.exec("ALTER FUNCTION threadsave_hero_index(uuid,timestamptz) RENAME TO unavailable_test_index")
      try {
        expect((await image()).structuredContent).toMatchObject({ status: "image_unavailable" })
        expect((await call("search_threadsave")).structuredContent).toMatchObject({ items: [{ hero_image: "thumbnail_status_unavailable" }] })
        expect(cdn).not.toHaveBeenCalled()
      } finally {
        await db.exec("ALTER FUNCTION unavailable_test_index(uuid,timestamptz) RENAME TO threadsave_hero_index")
      }
      serveImage(403, "text/plain", [])
      expect((await image({ image_index: 2 })).structuredContent).toMatchObject({ http_status: 403 })
      expect(cdn).toHaveBeenCalledTimes(1)
      saved.archives[0].deletedAt = 100
      await db.query("UPDATE threadsave_archive SET payload=$1", [JSON.stringify(saved)])
      expect((await image()).structuredContent).toMatchObject({ error: "not_found" })
      expect(cdn).toHaveBeenCalledTimes(1)
      for (const invalid of [{ owner_id: other }, { include_deleted: true }, { limit: 5000 }, { scope: "trash" }]) {
        expect((await call("search_threadsave", invalid)).isError).toBe(true)
      }
      expect((await call("propose_blog")).isError).toBe(true)
      await db.exec("UPDATE threadsave_archive SET payload = NULL")
      expect((await call("search_threadsave")).structuredContent).toMatchObject({ error: "not_synced" })
      await db.exec("UPDATE threadsave_archive SET payload = '{}'::jsonb")
      expect((await call("search_threadsave")).structuredContent).toMatchObject({ error: "threadsave_unavailable" })
    } finally { await sdk.close() }
    const access = tokens!.access_token
    expect((await proposals(check(access, proposalOAuth.resource()))).status).toBe(401)
    expect((await library(check(access))).status).toBe(405)
    await db.query("UPDATE threadsave_archive SET owner_id = $1", [other])
    expect((await library(check(access))).status).toBe(401)
    await db.query("UPDATE threadsave_archive SET owner_id = $1", [owner])
    await db.query("UPDATE auth.users SET raw_app_meta_data='{}' WHERE id=$1", [owner])
    expect((await library(check(access))).status).toBe(401)
    await db.query("UPDATE auth.users SET raw_app_meta_data=$1 WHERE id=$2", [JSON.stringify({ role: "admin" }), owner])
    const refresh = { grant_type: "refresh_token", refresh_token: tokens!.refresh_token! }
    expect((await exchange(tokenRequest({ ...refresh, scope: "pingu.proposals" }))).status).toBe(400)
    const renewed = await (await exchange(tokenRequest(refresh))).json()
    expect(renewed.scope).toBe(oauth.scope)
    expect((await library(check(access))).status).toBe(401)
    await oauth.disconnectClient(owner, client.id)
    expect((await library(check(renewed.access_token))).status).toBe(401)
    expect((await db.query("SELECT id FROM threadsave_mcp_grants")).rows).toEqual([])
  }, 30000)

  it("never lets an existing Pingu client or proposal bearer read the library", async () => {
    const p = await proposalOAuth.registerClient(owner, chatgptRedirect)
    const pair = await pkceChallenge()
    const params = { client_id: p.id, redirect_uri: chatgptRedirect, state: "original", response_type: "code",
      code_challenge: pair.code_challenge, code_challenge_method: "S256" }
    expect(await oauth.startWindowPairing({ ...params, resource: libraryUrl })).toBeNull()
    const url = new URL(await proposalOAuth.consentRedirect(owner, { ...params, resource: proposalOAuth.resource() }, true))
    const fields = { grant_type: "authorization_code", code: url.searchParams.get("code")!,
      code_verifier: pair.code_verifier, redirect_uri: chatgptRedirect }
    expect((await exchange(tokenRequest(fields, p))).status).toBe(401)
    expect((await exchange(tokenRequest(fields))).status).toBe(400)
    const token = await proposalOAuth.exchangeToken(tokenRequest({ ...fields, resource: proposalOAuth.resource() }, p))
    expect(token.status).toBe(200)
    const access = (await token.json()).access_token
    expect((await library(check(access))).status).toBe(401)
    await oauth.disconnectClient(owner, client.id)
    expect((await proposals(check(access, proposalOAuth.resource()))).status).toBe(405)
  })

  it("denies browser database roles and pins the identity function search path", async () => {
    const rls = await db.query("SELECT relrowsecurity FROM pg_class WHERE relname IN ('threadsave_mcp_clients','threadsave_mcp_grants')")
    expect(rls.rows).toEqual([{ relrowsecurity: true }, { relrowsecurity: true }])
    const fn = await db.query<{ proconfig: string[] }>("SELECT proconfig FROM pg_proc WHERE proname='threadsave_mcp_identity'")
    expect(fn.rows[0].proconfig.join()).toContain("search_path=")
    for (const role of ["anon", "authenticated"]) {
      await db.exec("SET ROLE " + role)
      try {
        for (const table of ["threadsave_mcp_clients", "threadsave_mcp_grants", "threadsave_archive"]) {
          await expect(db.query("SELECT * FROM " + table)).rejects.toThrow(/permission denied/)
        }
        await expect(db.query("SELECT public.threadsave_mcp_identity('x','y')")).rejects.toThrow(/permission denied/)
      } finally { await db.exec("RESET ROLE") }
    }
  })
})
