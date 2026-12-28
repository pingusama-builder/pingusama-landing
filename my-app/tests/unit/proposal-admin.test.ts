import { beforeEach, describe, expect, it, vi } from "vitest"
import { requireAdmin } from "@/lib/auth"
import { markOpened, reviewProposal } from "@/lib/proposals/store"
import { disconnectClient, registerClient } from "@/lib/proposals/oauth"
import { revalidatePath } from "next/cache"
import { connectAction, disconnectAction, markReadAction, reviewAction } from "@/app/admin/proposals/actions"

vi.mock("@/lib/auth", () => ({ requireAdmin: vi.fn() }))
vi.mock("@/lib/proposals/store", () => ({ markOpened: vi.fn(), reviewProposal: vi.fn() }))
vi.mock("@/lib/proposals/oauth", () => ({ registerClient: vi.fn(), disconnectClient: vi.fn() }))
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
      () => markReadAction(id), () => reviewAction(publish),
      () => connectAction("https://chatgpt.com/connector_platform_oauth_redirect"),
      () => disconnectAction(id),
    ]) await expect(invoke()).rejects.toThrow("login required")
    for (const fn of [reviewProposal, markOpened, registerClient, disconnectClient, revalidatePath]) {
      expect(fn).not.toHaveBeenCalled()
    }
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

  it.each(["tinker", "blog"] as const)("invalidates only the right public pages when publishing %s", async (kind) => {
    vi.mocked(reviewProposal).mockResolvedValue({ kind, status: "published", slug: "the-lamp" })
    expect((await reviewAction(publish)).ok).toBe(true)
    const paths = vi.mocked(revalidatePath).mock.calls.map(([path]) => path)
    const publicPaths = kind === "blog" ? ["/", "/blog", "/blog/the-lamp", "/admin/blog"]
      : ["/portrait/tinker", "/api/tinker-entries", "/admin/tinker"]
    expect(paths).toEqual(["/admin/proposals", "/admin/proposals/" + id, ...publicPaths])
  })
})
