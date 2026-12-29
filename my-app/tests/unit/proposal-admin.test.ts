import { beforeEach, describe, expect, it, vi } from "vitest"
import { requireAdmin } from "@/lib/auth"
import { approveTbr, markOpened, reviewProposal } from "@/lib/proposals/store"
import { approveWindowPairing, disconnectClient, pairingOrigin, registerClient } from "@/lib/proposals/oauth"
import { revalidatePath } from "next/cache"
import { approvePairAction, approveTbrAction, connectAction, disconnectAction, markReadAction, reviewAction } from "@/app/admin/proposals/actions"

vi.mock("@/lib/auth", () => ({ requireAdmin: vi.fn() }))
vi.mock("@/lib/proposals/store", () => ({ approveTbr: vi.fn(), markOpened: vi.fn(), reviewProposal: vi.fn() }))
vi.mock("@/lib/proposals/oauth", () => ({
  registerClient: vi.fn(), disconnectClient: vi.fn(), approveWindowPairing: vi.fn(), pairingOrigin: vi.fn(),
}))
vi.mock("next/headers", () => ({ headers: async () => new Headers() }))
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }))

const owner = "10000000-0000-4000-8000-000000000001"
const id = "30000000-0000-4000-8000-000000000001"
const publish = { id, revision: 1, action: "publish" } as const

beforeEach(() => {
  vi.resetAllMocks()
  vi.mocked(requireAdmin).mockResolvedValue({ id: owner, app_metadata: { role: "admin" } })
})

describe("review actions enforce human admin authority", () => {
  it("checks the admin session for every action, including reads and pairing", async () => {
    vi.mocked(requireAdmin).mockRejectedValue(new Error("login required"))
    for (const invoke of [
      () => markReadAction(id), () => reviewAction(publish), () => approveTbrAction([{ id, revision: 1 }]),
      () => connectAction("https://chatgpt.com/connector_platform_oauth_redirect"),
      () => disconnectAction(id), () => approvePairAction(id, "1234"),
    ]) await expect(invoke()).rejects.toThrow("login required")
    for (const fn of [approveTbr, reviewProposal, markOpened, registerClient, disconnectClient, approveWindowPairing, revalidatePath]) {
      expect(fn).not.toHaveBeenCalled()
    }
  })

  it("only approves on the Pingu origin and derives the owner from the session", async () => {
    vi.mocked(pairingOrigin).mockReturnValue(false)
    expect(await approvePairAction(id, "1234")).toBe(false)
    expect(approveWindowPairing).not.toHaveBeenCalled()
    vi.mocked(pairingOrigin).mockReturnValue(true)
    vi.mocked(approveWindowPairing).mockResolvedValue(true)
    expect(await approvePairAction(id, "1234")).toBe(true)
    expect(approveWindowPairing).toHaveBeenCalledWith(owner, id, "1234")
  })

  it("forbids a publish with injected draft, owner, HTML or revision", async () => {
    for (const changed of [{ edit: { title: "unsaved" } }, { owner_id: id }, { html: "<img>" }, { revision: 0 }]) {
      expect((await reviewAction({ ...publish, ...changed })).ok).toBe(false)
    }
    expect(reviewProposal).not.toHaveBeenCalled()
  })

  it("handles stale reviews and keeps the conflict private", async () => {
    vi.mocked(reviewProposal).mockResolvedValue({ error: "stale" })
    expect(await reviewAction(publish)).toMatchObject({ ok: false, stale: true })
    expect(reviewProposal).toHaveBeenCalledWith(owner, publish)
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it("accepts only distinct IDs and saved revisions, derives the owner and refreshes published books", async () => {
    const first = { id, revision: 2 }, second = { id: "40000000-0000-4000-8000-000000000001", revision: 1 }
    for (const bad of [[], [first, first], [publish], [{ ...first, cover: "flat-front" }],
      [{ ...first, owner_id: owner }], [{ id, revision: 0 }], Array(21).fill(first)]) {
      expect((await approveTbrAction(bad)).ok).toBe(false)
    }
    expect(approveTbr).not.toHaveBeenCalled()
    vi.mocked(approveTbr).mockResolvedValueOnce([{ id, status: "published", slug: "key" }, { id: second.id, error: "stale" }])
    expect(await approveTbrAction([first, second])).toMatchObject({
      ok: true, items: [{ id, error: null }, { id: second.id, error: expect.stringContaining("更新") }],
    })
    expect(approveTbr).toHaveBeenCalledWith(owner, [first, second])
    expect(vi.mocked(revalidatePath).mock.calls.map(([path]) => path)).toEqual([
      "/admin/proposals", "/admin/proposals/" + id, "/admin/proposals/" + second.id, "/", "/admin/bench",
    ])
  })

  it("also refreshes Bench for a single book without touching Blog or Tinker", async () => {
    vi.mocked(reviewProposal).mockResolvedValue({ kind: "tbr", status: "published", slug: "key" })
    expect((await reviewAction(publish)).ok).toBe(true)
    expect(vi.mocked(revalidatePath).mock.calls.map(([path]) => path)).toEqual([
      "/admin/proposals", "/admin/proposals/" + id, "/", "/admin/bench",
    ])
  })

  it.each(["tinker", "blog"] as const)("invalidates only the right public pages when publishing %s", async (kind) => {
    vi.mocked(reviewProposal).mockResolvedValue({ kind, status: "published", slug: "the-lamp" })
    expect((await reviewAction(publish)).ok).toBe(true)
    const paths = vi.mocked(revalidatePath).mock.calls.map(([path]) => path)
    const publicPaths = kind === "blog" ? ["/", "/blog", "/blog/the-lamp", "/admin/blog"]
      : ["/portrait/tinker", "/api/tinker-entries", "/admin/tinker"]
    expect(paths).toEqual(["/admin/proposals", "/admin/proposals/" + id, ...publicPaths])
  })
})
