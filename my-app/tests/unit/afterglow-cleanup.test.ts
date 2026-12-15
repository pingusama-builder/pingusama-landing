import { beforeEach, describe, expect, test, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  remove: vi.fn(),
}))

vi.mock("@/lib/supabase/server", () => ({
  createServiceClient: () => ({
    storage: {
      from: () => ({
        list: mocks.list,
        remove: mocks.remove,
      }),
    },
  }),
}))

vi.mock("@/lib/db/afterglow", () => ({
  getAfterglowEntries: vi.fn(),
  getAfterglowStorageUsage: vi.fn(),
  deleteAfterglowWriteEventsBefore: vi.fn(),
}))

import {
  cleanupOrphanedAfterglowObjects,
  removeUnreferencedAfterglowObjects,
} from "@/lib/afterglow/cleanup"
import { listAfterglowObjects } from "@/lib/afterglow/storage"
import {
  deleteAfterglowWriteEventsBefore,
  getAfterglowEntries,
} from "@/lib/db/afterglow"

const SHA_A = "a".repeat(64)
const SHA_B = "b".repeat(64)

beforeEach(() => {
  vi.clearAllMocks()
  mocks.remove.mockResolvedValue({ data: [], error: null })
  vi.mocked(deleteAfterglowWriteEventsBefore).mockResolvedValue(undefined)
})

describe("listAfterglowObjects pagination", () => {
  test("walks EVERY hash folder on a page (multiple folders; not just the first)", async () => {
    mocks.list.mockImplementation(async (dir: string) => {
      if (dir === "by-hash") {
        return { data: [{ name: "hash-a" }, { name: "hash-b" }], error: null }
      }
      if (dir === "by-hash/hash-a") {
        return {
          data: [{ name: "a.ts", updated_at: "2026-12-01T00:00:00Z" }],
          error: null,
        }
      }
      if (dir === "by-hash/hash-b") {
        return {
          data: [{ name: "b.ts", updated_at: "2026-12-02T00:00:00Z" }],
          error: null,
        }
      }
      return { data: [], error: null }
    })

    const objs = await listAfterglowObjects()
    expect(objs.map((o) => o.path)).toEqual([
      "by-hash/hash-a/a.ts",
      "by-hash/hash-b/b.ts",
    ])
  })

  test("advances the top-level offset once per page (more than 100 folders)", async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({ name: `folder-${i}` }))
    const seenTopOffsets: number[] = []
    mocks.list.mockImplementation(async (dir: string, opts?: { offset?: number }) => {
      if (dir === "by-hash") {
        const off = opts?.offset ?? 0
        seenTopOffsets.push(off)
        if (off === 0) return { data: page1, error: null }
        if (off === 100) return { data: [{ name: "folder-last" }], error: null }
        return { data: [], error: null }
      }
      const folder = dir.split("/")[1]
      return {
        data: [{ name: `${folder}.ts`, updated_at: "2026-12-01T00:00:00Z" }],
        error: null,
      }
    })

    const objs = await listAfterglowObjects()
    expect(objs).toHaveLength(101)
    expect(objs.some((o) => o.path === "by-hash/folder-last/folder-last.ts")).toBe(true)
    // Second top-level page was requested at offset 100 (not 100*100).
    expect(seenTopOffsets).toEqual([0, 100])
  })
})

describe("cleanup references are keyed by full storage path", () => {
  test("removeUnreferenced: same sha256 under a different filename is a distinct object", async () => {
    vi.mocked(getAfterglowEntries).mockResolvedValue([
      {
        attachments: [
          { kind: "stored", sha256: SHA_A, name: "foo.ts" },
        ],
      },
    ] as never)

    const removed = await removeUnreferencedAfterglowObjects([
      { sha256: SHA_A, name: "foo.ts" },
      { sha256: SHA_A, name: "bar.ts" },
    ])

    // foo.ts is still referenced; bar.ts (same sha, different path) is not.
    expect(removed).toEqual([`by-hash/${SHA_A}/bar.ts`])
    expect(mocks.remove).toHaveBeenCalledTimes(1)
    expect(mocks.remove).toHaveBeenCalledWith([`by-hash/${SHA_A}/bar.ts`])
  })

  test("cleanupOrphaned: removes only unreferenced objects older than 14 days and prunes 7-day write events", async () => {
    const NOW = Date.parse("2026-12-15T00:00:00.000Z")
    vi.mocked(getAfterglowEntries).mockResolvedValue([
      {
        attachments: [{ kind: "stored", sha256: SHA_A, name: "foo.ts" }],
      },
    ] as never)

    mocks.list.mockImplementation(async (dir: string) => {
      if (dir === "by-hash") {
        return { data: [{ name: SHA_A }, { name: SHA_B }], error: null }
      }
      if (dir === `by-hash/${SHA_A}`) {
        return {
          data: [
            // Referenced — old but still referenced → must NOT be removed.
            { name: "foo.ts", updated_at: "2026-10-01T00:00:00.000Z" },
          ],
          error: null,
        }
      }
      if (dir === `by-hash/${SHA_B}`) {
        return {
          data: [
            // Orphan older than 14 days → remove.
            { name: "old.md", updated_at: "2026-11-01T00:00:00.000Z" },
            // Orphan but recent (1 day old) → keep.
            { name: "new.md", updated_at: "2026-12-14T00:00:00.000Z" },
          ],
          error: null,
        }
      }
      return { data: [], error: null }
    })

    const removed = await cleanupOrphanedAfterglowObjects(NOW)
    expect(removed).toEqual([`by-hash/${SHA_B}/old.md`])
    expect(mocks.remove).toHaveBeenCalledTimes(1)
    expect(mocks.remove).toHaveBeenCalledWith([`by-hash/${SHA_B}/old.md`])

    // Rate-limit event retention: prune rows older than 7 days.
    expect(deleteAfterglowWriteEventsBefore).toHaveBeenCalledWith(
      "2026-12-08T00:00:00.000Z",
    )
  })
})
