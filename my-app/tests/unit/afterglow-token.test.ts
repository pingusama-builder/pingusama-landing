import { createHash } from "node:crypto"
import { beforeEach, describe, expect, test, vi } from "vitest"

vi.mock("@/lib/auth", () => ({
  requireAdmin: vi.fn(),
  getCurrentUser: vi.fn(),
  isAdmin: vi.fn(),
}))
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }))
vi.mock("@/lib/afterglow/cleanup", () => ({
  removeUnreferencedAfterglowObjects: vi.fn(),
}))
vi.mock("@/lib/afterglow/http", () => ({
  sha256Hex: (value: string) =>
    createHash("sha256").update(value, "utf8").digest("hex"),
}))
vi.mock("@/lib/db/afterglow", () => ({
  createAfterglowEntry: vi.fn(),
  deleteAfterglowEntry: vi.fn(),
  getAfterglowEntries: vi.fn(),
  getAfterglowEntryById: vi.fn(),
  getAfterglowEntryBySlug: vi.fn(),
  getAfterglowIngestKeyHash: vi.fn(),
  getAfterglowIngestKeyMeta: vi.fn(),
  getAfterglowSlugs: vi.fn(),
  setAfterglowIngestKeyHash: vi.fn(),
  updateAfterglowEntry: vi.fn(),
}))

import { requireAdmin } from "@/lib/auth"
import { setAfterglowIngestKeyHash } from "@/lib/db/afterglow"
import {
  revokeAfterglowIngestKeyAction,
  rotateAfterglowIngestKeyAction,
} from "@/app/admin/afterglow/actions"

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(requireAdmin).mockResolvedValue({ id: "admin", app_metadata: { role: "admin" } })
  vi.mocked(setAfterglowIngestKeyHash).mockResolvedValue(undefined)
})

describe("返景 ingest key admin actions", () => {
  test("rotate generates a 64-hex token and persists only its sha256 hash", async () => {
    const result = await rotateAfterglowIngestKeyAction()
    expect(result.success).toBe(true)
    if (!result.success) return
    expect(result.token).toMatch(/^[a-f0-9]{64}$/)
    const expectedHash = createHash("sha256").update(result.token, "utf8").digest("hex")
    expect(setAfterglowIngestKeyHash).toHaveBeenCalledWith(expectedHash)
    // plaintext token must never be passed to the DB layer
    expect(vi.mocked(setAfterglowIngestKeyHash).mock.calls[0][0]).not.toBe(result.token)
  })

  test("rotate and revoke both call requireAdmin() first and write nothing if it rejects", async () => {
    vi.mocked(requireAdmin).mockRejectedValue(new Error("redirect"))

    const rot = await rotateAfterglowIngestKeyAction()
    expect(rot.success).toBe(false)
    expect(setAfterglowIngestKeyHash).not.toHaveBeenCalled()

    const rev = await revokeAfterglowIngestKeyAction()
    expect(rev.success).toBe(false)
    expect(setAfterglowIngestKeyHash).not.toHaveBeenCalled()
    expect(requireAdmin).toHaveBeenCalledTimes(2)
  })

  test("revoke nulls the active key hash (fail closed)", async () => {
    const result = await revokeAfterglowIngestKeyAction()
    expect(result.success).toBe(true)
    expect(requireAdmin).toHaveBeenCalled()
    expect(setAfterglowIngestKeyHash).toHaveBeenCalledWith(null)
  })
})
