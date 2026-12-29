import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { randomBytes } from "node:crypto"
import sharp from "sharp"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import { POST as library } from "@/app/threadsave/mcp/route"
import { POST as proposals } from "@/app/mcp/route"
import { GET as publicCover } from "@/app/api/bench/tbr-cover/[id]/route"
import { chatgptRedirect, proposalOAuth, threadsaveOAuth } from "@/lib/proposals/oauth"
import { approveTbr, getProposal, listProposals, reviewProposal, submitProposal } from "@/lib/proposals/store"
import { digest } from "@/lib/threadsave-sync"
import { validateShelf } from "@/lib/book-selection"
import { prepareShelfCovers } from "@/lib/shelf-covers"
import { saveShelf } from "@/lib/db/bench"
import type { ShelfData } from "@/lib/books"
import { other, owner, proposalDb } from "../isolated/proposal-db"
import { rest } from "../isolated/proposal-rest"
import { snapshot } from "../fixtures/threadsave"

const local = "https://tbr.test"
const api = "https://isolated.test"
let db: Awaited<ReturnType<typeof proposalDb>>
let reader: Client, writer: Client, sender: { client_id: string; owner_id: string }
let image: Buffer, ref: string, plainRef: string, version: string
let failures: string[] = []

async function connect(read: boolean) {
  const oauth = read ? threadsaveOAuth : proposalOAuth
  const { id } = await oauth.registerClient(owner, chatgptRedirect)
  if (!read) sender = { client_id: id, owner_id: owner }
  const access = randomBytes(32).toString("base64url")
  const table = read ? "threadsave_mcp_grants" : "pingu_mcp_grants"
  await db.query("INSERT INTO " + table + "(client_id,resource,scope,access_hash,refresh_hash,access_until,expires_at) " +
    "VALUES ($1,$2,$3,$4,$5,now()+interval '1 hour',now()+interval '1 day')",
  [id, oauth.resource(), oauth.scope, digest(access), digest("refresh-" + access)])
  const client = new Client({ name: "isolated", version: "1" })
  const route = read ? library : proposals
  await client.connect(new StreamableHTTPClientTransport(new URL(oauth.resource()), {
    requestInit: { headers: { Authorization: "Bearer " + access } },
    fetch: (url, init) => route(new Request(url, init)),
  }))
  return client
}

beforeAll(async () => {
  db = await proposalDb()
  vi.stubEnv("PINGU_MCP_ORIGIN", local)
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", api)
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "isolated-only")
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    try {
      if (new URL(req.url).origin !== api) throw new Error("Network disabled")
      return await rest(db, req)
    } catch (error) {
      failures.push(error instanceof Error ? error.message : "unknown error")
      throw error
    }
  })
  reader = await connect(true)
  writer = await connect(false)
  image = await sharp({ create: { width: 320, height: 480, channels: 3, background: "#345677" } }).jpeg().toBuffer()
}, 60000)

const search = async () => {
  const result = await reader.callTool({ name: "search_threadsave", arguments: { category: "書" } })
  expect(result.isError).toBeFalsy()
  return (result.structuredContent as { items: { archive_code: string; book_ref: string; hero_image: string }[] }).items
}
type Outcome = { index: number; proposal_id: string; batch_id: string; result?: string; status?: string; error?: string }
const batch = async (books: object[]) => {
  const result = await writer.callTool({ name: "propose_tbr", arguments: { books } })
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy()
  return (result.structuredContent as { items: Outcome[] }).items
}
const single = (id: string, revision = 1) => reviewProposal(owner, { action: "publish", id, revision })
const cover = (id: string) => publicCover(new Request(local), { params: Promise.resolve({ id }) })
const shelf = async () => (await db.query<{ data: ShelfData }>("SELECT data FROM bench WHERE key='shelf'")).rows[0].data
const thumbnail = () => ({ book_ref: ref, title: "山海之間", authors: ["一人", "二人"], publisher: "山城", cover: "flat-front", private_note: "私人原因" })
const plain = () => ({ book_ref: plainRef, title: "另一冊", isbn: "0-306-40615-2" })

beforeEach(async () => {
  failures = []
  await db.exec("TRUNCATE content_proposals, bench, bench_tbr_covers, threadsave_heroes")
  const payload = snapshot()
  payload.categories.push("書")
  for (const [code, deletedAt] of [["book1", 0], ["book2", 0], ["trash", 123]] as const) {
    const a = structuredClone(payload.archives[0])
    a.code = a.posts[0].code = code
    a.url = a.posts[0].url = "https://www.threads.com/t/" + code
    a.deletedAt = deletedAt
    a.category = "書"
    if (code === "book2") a.posts[0].media = []
    payload.archives.push(a)
  }
  await db.query("UPDATE threadsave_archive SET payload=$1,accepted_at=now() WHERE id=1", [JSON.stringify(payload)])
  await db.query("INSERT INTO bench(key,data) VALUES ('shelf',$1)", [JSON.stringify({
    currentlyReading: [{ isbn13: "9780140328721", note: "keep me" }], tbr: [], extra: "preserved",
  })])
  const hero = await db.query<{ version: string }>("INSERT INTO threadsave_heroes(owner_id,archive_code,source_hash,jpeg) " +
    "SELECT $1,s.archive_code,s.source_hash,$2 FROM threadsave_archive,threadsave_hero_sources(payload,'book1') s RETURNING version",
  [owner, image])
  version = hero.rows[0].version
  const saves = await search()
  expect(saves).toHaveLength(2)
  ref = saves.find(s => s.archive_code === "book1")!.book_ref
  plainRef = saves.find(s => s.archive_code === "book2")!.book_ref
  expect(ref).toMatch(/^[0-9a-f]{32}$/)
  expect(plainRef).toMatch(/^[0-9a-f]{32}$/)
})
afterEach(() => { expect(failures).toEqual([]) })
afterAll(async () => {
  await reader?.close()
  await writer?.close()
  await db?.close()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe("Threadsave → Pingu → Bench TBR", () => {
  it("keeps each OAuth scope separate and provides opaque refs only for active books", async () => {
    const read = (archive_code: string) => reader.callTool({ name: "get_threadsave_post", arguments: { archive_code } })
    const detail = await read("book1")
    expect(detail.structuredContent).toMatchObject({ book_ref: ref, hero_image: "synced_thumbnail" })
    expect(JSON.stringify(detail)).not.toMatch(/cdninstagram|私人筆記|tbr_seed|phone-one/)
    expect((await read("ROOT123")).structuredContent).not.toHaveProperty("book_ref")
    expect((await read("trash")).structuredContent).not.toHaveProperty("book_ref")
    expect((await reader.callTool({ name: "propose_tbr", arguments: { books: [plain()] } })).isError).toBe(true)
    expect((await writer.callTool({ name: "get_threadsave_post", arguments: { archive_code: "book1" } })).isError).toBe(true)
    for (const books of [[], Array(21).fill(plain()), [{ ...plain(), cover_url: "https://example.test" }],
      [{ ...plain(), title: "https://untrusted.test" }], [{ ...plain(), hero_version: version }],
      [{ ...plain(), status: "published" }], [{ ...plain(), owner_id: other }]]) {
      expect((await writer.callTool({ name: "propose_tbr", arguments: { books } })).isError).toBe(true)
    }
    expect((await listProposals(owner, "pending", 1)).count).toBe(0)
  })

  it("accepts independent items, skips errors and retries without overwriting edits or leaking data", async () => {
    const first = { ...thumbnail(), request_id: "batch-1-a" }
    const items = await batch([first, plain(), { ...first, title: "衝突" },
      { ...plain(), title: "另一個版本名" }, { ...plain(), isbn: "wrong" },
      { ...plain(), title: "冇圖", cover: "flat-front" }, { ...plain(), book_ref: "f".repeat(32) },
      { ...plain(), isbn: "9780140328721" }, { ...thumbnail(), title: "同帖另一本", cover: "none" }])
    expect(items.map(x => x.index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8])
    expect(items.map(x => x.error || x.result)).toEqual(["received", "received", "request_conflict", "already_proposed",
      "invalid_isbn", "no_thumbnail", "refresh_source", "on_shelf", "received"])
    expect(new Set([items[0].batch_id,items[1].batch_id,items[8].batch_id]).size).toBe(1)
    expect(items[3].proposal_id).toBe(items[1].proposal_id)
    expect(JSON.stringify(items)).not.toMatch(/山海|私人|book1|book2|version|cdninstagram/)
    const pending = await listProposals(owner, "pending", 1, items[0].batch_id)
    expect(pending.count).toBe(3)
    expect(pending.rows.map(r => r.label)).toEqual(["山海之間", "另一冊", "同帖另一本"])
    expect(pending.rows.find(b => b.id === items[0].proposal_id)).toMatchObject({ authors: first.authors, hero_version: version, cover: "flat-front" })
    expect((await listProposals(other, "pending", 1)).count).toBe(0)
    expect((await shelf()).tbr).toHaveLength(0)
    const id = items[0].proposal_id
    expect((await cover(version)).status).toBe(404)
    expect((await cover(id)).status).toBe(404)
    expect((await db.query("SELECT * FROM bench_tbr_covers")).rows).toHaveLength(0)
    expect(await reviewProposal(owner, { action: "save", id, revision: 1, edit: { topic: "新名", cover: "none" } })).toMatchObject({ status: "pending" })
    expect((await batch([first]))[0]).toMatchObject({ result: "retry", proposal_id: id })
    expect((await getProposal(owner, id))?.label).toBe("新名")
    expect(await single(id)).toEqual({ error: "stale" })
    expect(await single(id, 2)).toMatchObject({ status: "published" })
    expect((await shelf()).tbr[0].selection?.book).toMatchObject({ title: "新名", coverUrl: null })
    expect((await db.query("SELECT * FROM bench_tbr_covers")).rows).toHaveLength(0)
  })

  it("publishes only checked saved revisions, with an independent cover surviving moves and private deletion", async () => {
    const [a, b, c, d] = await batch([thumbnail(), plain(), { book_ref: ref, title: "擱置" }, { book_ref: ref, title: "拒絕" }])
    const edit = { topic: "修訂書名", authors: ["新作者"], isbn: "9780306406157", cover: "none" }
    await reviewProposal(owner, { action: "save", id: b.proposal_id, revision: 1, edit })
    await reviewProposal(owner, { action: "hold", id: c.proposal_id, revision: 1 })
    await reviewProposal(owner, { action: "reject", id: d.proposal_id, revision: 1 })
    const lamp = await submitProposal(sender, "tinker", { topic: "X", prompt: "Y" })
    if ("error" in lamp) throw new Error("no lamp")
    const items = [a, b, c, d, lamp].map(({ proposal_id: id }) => ({ id, revision: 1 }))
    expect((await approveTbr(other, items)).every(item => "error" in item)).toBe(true)
    const results = await approveTbr(owner, items)
    expect(results.map(r => "error" in r ? r.error : r.status)).toEqual(["published","stale","stale","stale","stale"])
    expect((await getProposal(owner, c.proposal_id))?.status).toBe("held")
    expect((await getProposal(owner, d.proposal_id))?.status).toBe("rejected")
    expect((await getProposal(owner, lamp.proposal_id))?.status).toBe("pending")
    expect(await single(a.proposal_id)).toEqual({ error: "stale" })
    const receipt = await writer.callTool({ name: "get_proposal_status", arguments: { proposal_id: a.proposal_id } })
    expect(receipt.structuredContent).toMatchObject({ status: "published", kind: "tbr" })
    expect(JSON.stringify(receipt)).not.toMatch(/book1|原因|山海|version/)
    expect(await single(b.proposal_id, 2)).toMatchObject({ status: "published" })
    const data = await shelf()
    expect(data).toMatchObject({ extra: "preserved", currentlyReading: [{ note: "keep me" }] })
    expect(data.tbr.map(e => e.selection?.book.title)).toEqual(["山海之間", "修訂書名"])
    expect(data.tbr[1].isbn13).toBe("9780306406157")
    for (const privateValue of [version, "私人原因", "book1", "book2", "cdninstagram", ref, a.proposal_id, a.batch_id, "/api/threadsave"]) {
      expect(JSON.stringify(data)).not.toContain(privateValue)
    }
    const entry = data.tbr[0]
    const book = entry.selection!.book
    expect(book.coverAsset).toMatchObject({ format: "flat-front", status: "available", sha256: digest(image), source: "manual" })
    expect(book.coverUrl).toMatch(/^\/api\/bench\/tbr-cover\//)
    const id = book.coverUrl!.split("/").at(-1)!
    expect((await cover(version)).status).toBe(404)
    expect((await cover(a.proposal_id)).status).toBe(404)
    const one = { currentlyReading: [], tbr: [entry] }
    const saved = await prepareShelfCovers(validateShelf(one), one)
    expect(saved.tbr[0].selection?.book.coverAsset).toEqual(book.coverAsset)
    await db.exec("DELETE FROM threadsave_heroes; UPDATE threadsave_archive SET payload=NULL")
    const moved = { currentlyReading: [entry], tbr: [data.tbr[1]] }
    await db.query("UPDATE bench SET data=$1 WHERE key='shelf'", [JSON.stringify(moved)])
    const jpeg = await cover(id)
    expect(jpeg.headers.get("Content-Type")).toBe("image/jpeg")
    expect(Buffer.from(await jpeg.arrayBuffer())).toEqual(image)
    await db.query("UPDATE bench SET data=$1 WHERE key='shelf'", [JSON.stringify({ ...moved, currentlyReading: [] })])
    expect((await cover(id)).status).toBe(404)
  })

  it("prevents a changed thumbnail being substituted, without blocking other books", async () => {
    const [a, b] = await batch([thumbnail(), plain()])
    await db.exec("UPDATE threadsave_heroes SET version=gen_random_uuid()")
    expect((await batch([{ ...thumbnail(), title: "再投稿" }]))[0].error).toBe("refresh_source")
    const results = await approveTbr(owner, [a,b].map(item => ({ id: item.proposal_id, revision: 1 })))
    expect(results).toMatchObject([{ error: "cover_changed" }, { status: "published" }])
    expect((await getProposal(owner, a.proposal_id))?.status).toBe("pending")
    expect((await shelf()).tbr).toHaveLength(1)
    expect((await db.query("SELECT * FROM bench_tbr_covers")).rows).toHaveLength(0)
    await db.exec("UPDATE threadsave_archive SET payload=jsonb_set(payload,'{archives,1,category}','\"其他\"')")
    expect(await single(a.proposal_id)).toMatchObject({ error: "source_changed" })
  })

  it("enforces the current shelf, per-hour quota, shared author and edition identity at write time", async () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ book_ref: ref, title: "第 " + i + " 本" }))
    const first = await batch(many)
    expect(first.every(r => r.status === "pending")).toBe(true)
    const second = await batch(many.map(({ title, ...input }) => ({ ...input, title: "續" + title })))
    expect(second.filter(r => r.error === "rate_limited")).toHaveLength(10)
    expect((await batch([many[0]]))[0].proposal_id).toBe(first[0].proposal_id)
    const existing = Array.from({ length: 99 }, () => ({ isbn13: "9780140328721", note: "preserved" }))
    existing[0] = { ...existing[0], isbn13: "", ...{ selection: { book: { title: "《第０本》", authors: [] } } } }
    await db.query("UPDATE bench SET data=$1", [JSON.stringify({ currentlyReading: existing, tbr: [] })])
    const results = await approveTbr(owner, first.slice(0, 3).map(item => ({ id: item.proposal_id, revision: 1 })))
    expect(results).toMatchObject([{ error: "on_shelf" }, { status: "published" }, { error: "shelf_full" }])
    expect((await shelf()).tbr).toHaveLength(1)
    expect((await shelf()).currentlyReading).toEqual(existing)
  })

  it("refuses a stale whole-shelf write before or after a previous approval, allowing an intentional fresh edit", async () => {
    const [a, b] = await batch([thumbnail(), { book_ref: ref, title: "第二本" }])
    const initial = await shelf()
    await single(a.proposal_id)
    const first = await shelf()
    expect(first.tbrGeneration).toBeTruthy()
    await expect(saveShelf(initial)).rejects.toThrow(/新書/)
    const updated = await prepareShelfCovers(validateShelf(first), first)
    expect(updated.tbrGeneration).toBe(first.tbrGeneration)
    updated.tbr[0].note = "intentional update"
    await saveShelf(updated)
    expect((await shelf()).tbr[0].note).toBe("intentional update")
    await single(b.proposal_id)
    await expect(saveShelf(updated)).rejects.toThrow(/新書/)
    const latest = await shelf()
    expect(latest.tbr).toHaveLength(2)
    expect(latest.tbr[0].selection?.book.coverUrl).toBe(first.tbr[0].selection?.book.coverUrl)
    await db.exec("DELETE FROM bench")
    await saveShelf(initial)
    expect(await shelf()).toEqual(initial)
  })

  it("locks down the extra table and all new procedures", async () => {
    const names = ["pingu_approve_tbr", "pingu_submit_tbr", "threadsave_tbr_refs", "bench_tbr_cover",
      "bench_book_key", "bench_same_book", "bench_contains_book", "bench_prune_tbr_covers"]
    const grants = await db.query<{ proname: string; proconfig: string[]; open: boolean }>(
      "SELECT proname,proconfig,has_function_privilege('anon',oid,'execute') OR " +
      "has_function_privilege('authenticated',oid,'execute') AS open FROM pg_proc WHERE proname=ANY($1::text[])", [names])
    expect(grants.rows).toHaveLength(names.length)
    for (const row of grants.rows) {
      expect(row.proconfig[0]).toMatch(/^search_path=/)
      expect(row.open).toBe(false)
    }
    const table = await db.query("SELECT relrowsecurity FROM pg_class WHERE relname='bench_tbr_covers'")
    expect(table.rows).toEqual([{ relrowsecurity: true }])
    for (const role of ["anon", "authenticated", "service_role"]) {
      await db.exec("SET ROLE " + role)
      try {
        await expect(db.query("SELECT * FROM bench_tbr_covers")).rejects.toThrow(/permission denied/)
      } finally { await db.exec("RESET ROLE") }
    }
  })
})
