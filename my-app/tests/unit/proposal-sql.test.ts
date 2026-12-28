import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { other, owner, proposalDb, sender } from "../isolated/proposal-db"
import { chatgptRedirect } from "@/lib/proposals/oauth"

let db: Awaited<ReturnType<typeof proposalDb>>
const blog = { title: "原題", content_markdown: "**body**", category: "AI", tags: ["Pingu"] }
const tinker = { topic: "點燈", prompt: "重新問一次", project: "Pingu", harness: "Dot" }
const submit = async (key: string, draft = blog as object, kind = "blog", digest = "d") => {
  const { rows } = await db.query<{ r: { proposal_id: string; status: string; error?: string } }>(
    "SELECT public.pingu_submit_proposal($1,$2,$3,$4,$5,$6,$7,$8) r",
    [owner, sender, key, digest.repeat(64), kind, JSON.stringify(draft), "PRIVATE SOURCE", "PRIVATE NOTE"],
  )
  return rows[0].r
}
async function review(id: string, rev: number, action: string, edit: object | null = null, who = owner, slug = "new-post") {
  const { rows } = await db.query<{ r: { error?: string; status?: string } }>(
    "SELECT public.pingu_review_proposal($1,$2,$3,$4,$5,$6,$7,$8) r",
    [who, id, rev, action, edit && JSON.stringify(edit), slug, "<strong>body</strong>", "body"],
  )
  return rows[0].r
}

beforeAll(async () => {
  db = await proposalDb()
  await db.query("INSERT INTO public.pingu_mcp_clients(id, owner_id, secret_hash, redirect_uri) VALUES ($1,$2,$3,$4)",
    [sender, owner, "a".repeat(64), chatgptRedirect])
}, 30000)
afterAll(async () => { await db?.close() })

describe("Pingu PostgreSQL boundary", () => {
  it("enables RLS, denies anon/authenticated and pins the search path on every RPC", async () => {
    const { rows } = await db.query("SELECT relrowsecurity FROM pg_class WHERE relname IN ('content_proposals','pingu_mcp_grants','pingu_mcp_clients')")
    expect(rows).toEqual(Array(3).fill({ relrowsecurity: true }))
    const procs = await db.query<{ proconfig: string[] }>("SELECT proconfig FROM pg_proc WHERE proname LIKE 'pingu_%'")
    expect(procs.rows).toHaveLength(3)
    for (const fn of procs.rows) expect(fn.proconfig[0]).toMatch(/^search_path=/)
    for (const role of ["anon", "authenticated"]) {
      await db.exec("SET ROLE " + role)
      try {
        for (const table of ["pingu_mcp_grants", "pingu_mcp_clients", "content_proposals"]) {
          await expect(db.query("SELECT * FROM " + table)).rejects.toThrow(/permission denied/)
        }
        await expect(db.query("SELECT public.pingu_mcp_identity('x','y')")).rejects.toThrow(/permission denied/)
        await expect(submit("denied")).rejects.toThrow(/permission denied/)
        await expect(review(sender, 1, "publish")).rejects.toThrow(/permission denied/)
      } finally { await db.exec("RESET ROLE") }
    }
  })

  it("submits privately, preserves edits across retries and publishes exactly one reviewed revision", async () => {
    await db.exec("SET ROLE service_role")
    let id: string
    try {
      const receipt = await submit("blog")
      id = receipt.proposal_id
      expect(receipt.status).toBe("pending")
      expect(JSON.stringify(receipt)).not.toContain("PRIVATE")
      await db.query("UPDATE content_proposals SET opened_at = now() WHERE id = $1", [id])
      expect((await review(id, 1, "publish", null, other)).error).toBe("not_found")
      expect((await review(id, 1, "save", { ...blog, title: "新題" })).status).toBe("pending")
      expect(await submit("blog")).toEqual(receipt)
      expect((await submit("blog", blog, "blog", "e")).error).toBe("request_conflict")
      expect((await review(id, 1, "publish")).error).toBe("stale")
      expect((await review(id, 2, "publish", blog)).error).toBe("invalid")
      expect((await review(id, 2, "hold")).status).toBe("held")
      expect((await review(id, 3, "publish")).error).toBe("invalid")
      expect((await review(id, 3, "resume")).status).toBe("pending")
    } finally { await db.exec("RESET ROLE") }
    expect((await db.query("SELECT * FROM public.posts")).rows).toHaveLength(0)
    const results = await Promise.all([review(id, 4, "publish"), review(id, 4, "publish")])
    expect(results.map((r) => r.status ?? r.error).sort()).toEqual(["published", "stale"])
    const { rows } = await db.query("SELECT * FROM public.posts")
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ title: "新題", status: "published", author_id: owner, tags: ["Pingu"] })
    expect(JSON.stringify(rows)).not.toContain("PRIVATE")
    expect((await submit("blog")).status).toBe("published")
    expect((await review(id, 5, "reject")).error).toBe("stale")
  })

  it("rolls back a public slug collision and leaves the private proposal reviewable", async () => {
    const { proposal_id: id } = await submit("collision")
    await expect(review(id, 1, "publish")).rejects.toThrow(/duplicate key/)
    expect((await submit("collision")).status).toBe("pending")
    expect((await review(id, 1, "reject")).status).toBe("rejected")
    expect((await review(id, 2, "publish")).error).toBe("stale")
  })

  it("never copies private context into the public tinker source", async () => {
    for (const key of ["private-only", "editor-note"]) {
      const { proposal_id: id } = await submit(key, tinker, "tinker")
      const edit = key === "editor-note"
      if (edit) await review(id, 1, "save", { ...tinker, public_source: "人手寫嘅來源" })
      expect((await review(id, edit ? 2 : 1, "publish", null, owner, key)).status).toBe("published")
      const { rows } = await db.query("SELECT * FROM public.tinker_entries WHERE slug = $1", [key])
      expect(rows[0]).toMatchObject({ source: edit ? { note: "人手寫嘅來源" } : null, status: "published" })
      expect(JSON.stringify(rows)).not.toContain("PRIVATE")
    }
  })

  it("limits new writes without losing existing receipts", async () => {
    const count = (await db.query<{ n: number }>("SELECT count(*)::int n FROM content_proposals")).rows[0].n
    for (let i = count; i < 30; i++) expect((await submit("quota-" + i)).status).toBe("pending")
    expect((await submit("overflow")).error).toBe("rate_limited")
    expect((await submit("blog")).status).toBe("published")
  })
})
