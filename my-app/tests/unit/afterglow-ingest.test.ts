import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

vi.mock("@/lib/db/afterglow", () => ({
  findAfterglowEntriesByDedupeKey: vi.fn(),
  getAfterglowSlugs: vi.fn(),
  createAfterglowEntry: vi.fn(),
  updateAfterglowEntry: vi.fn(),
  getAfterglowEntryById: vi.fn(),
  getAfterglowStorageUsage: vi.fn(),
  countRecentAfterglowWrites: vi.fn(),
  recordAfterglowWrite: vi.fn(),
  getAfterglowIngestKeyHash: vi.fn(),
}))

vi.mock("@/lib/afterglow/storage", () => ({
  createAfterglowUploadUrl: vi.fn(),
  afterglowObjectExists: vi.fn(),
  getAfterglowObjectInfo: vi.fn(),
  createAfterglowDownloadUrl: vi.fn(),
  removeAfterglowObject: vi.fn(),
  listAfterglowObjects: vi.fn(),
}))

import {
  findAfterglowEntriesByDedupeKey,
  getAfterglowSlugs,
  createAfterglowEntry,
  updateAfterglowEntry,
  getAfterglowEntryById,
  getAfterglowStorageUsage,
  countRecentAfterglowWrites,
  recordAfterglowWrite,
  getAfterglowIngestKeyHash,
} from "@/lib/db/afterglow"
import {
  afterglowObjectExists,
  createAfterglowUploadUrl,
  getAfterglowObjectInfo,
} from "@/lib/afterglow/storage"
import { POST as ingest } from "@/app/api/afterglow/ingest/route"
import { POST as uploadUrls } from "@/app/api/afterglow/[id]/upload-urls/route"
import { POST as confirmAttachments } from "@/app/api/afterglow/[id]/confirm-attachments/route"
import { sha256Hex } from "@/lib/afterglow/http"

const TOKEN = "test-ingest-token"
const SHA = "9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e"

function envelopeRaw(extra = ""): string {
  return `---
afterglow: 1
title: Ingest Test Entry
kind: code
summary: a concise crystal summary
hold:
  type: steeping
  reason: let the layout settle for a few days
project:
  name: demo-project
  remote: github.com/robin/demo-project
git:
  version: v1.2.3-4-gabcdef0
  commit: abcdef0abcdef0abcdef0abcdef0abcdef0abcdef
  branch: main
  dirty: false
date: 2026-12-13T21:40:00+08:00
${extra}---

Body text.
`
}

function ingestRequest(body: string, headers: Record<string, string> = {}) {
  return new Request("https://site.example/api/afterglow/ingest", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "text/markdown; charset=utf-8",
      ...headers,
    },
    body,
  })
}

function uploadRequest(body: unknown) {
  return new Request("https://site.example/api/afterglow/e1/upload-urls", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  })
}

function confirmRequest(body: unknown) {
  return new Request("https://site.example/api/afterglow/e1/confirm-attachments", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  })
}

const ctx = (id = "e1") => ({ params: Promise.resolve({ id }) })

const prevToken = process.env.AFTERGLOW_INGEST_TOKEN

beforeEach(() => {
  vi.clearAllMocks()
  process.env.AFTERGLOW_INGEST_TOKEN = TOKEN
  vi.mocked(countRecentAfterglowWrites).mockResolvedValue(0)
  vi.mocked(recordAfterglowWrite).mockResolvedValue(undefined)
  vi.mocked(getAfterglowSlugs).mockResolvedValue([])
  vi.mocked(getAfterglowStorageUsage).mockResolvedValue({ totalBytes: 0, byHash: {} })
  vi.mocked(getAfterglowIngestKeyHash).mockResolvedValue(null)
  vi.mocked(afterglowObjectExists).mockResolvedValue(false)
  vi.mocked(getAfterglowObjectInfo).mockResolvedValue(null)
  vi.mocked(createAfterglowUploadUrl).mockResolvedValue(null)
  vi.mocked(updateAfterglowEntry).mockResolvedValue({ id: "e1" } as never)
})

afterEach(() => {
  if (prevToken === undefined) delete process.env.AFTERGLOW_INGEST_TOKEN
  else process.env.AFTERGLOW_INGEST_TOKEN = prevToken
})

describe("POST /api/afterglow/ingest — auth", () => {
  test("missing Bearer token → 401", async () => {
    const res = await ingest(
      new Request("https://site.example/api/afterglow/ingest", {
        method: "POST",
        headers: { "Content-Type": "text/markdown" },
        body: envelopeRaw(),
      }),
    )
    expect(res.status).toBe(401)
    expect(createAfterglowEntry).not.toHaveBeenCalled()
  })

  test("wrong Bearer token → 401 (timingSafeEqual)", async () => {
    const res = await ingest(ingestRequest(envelopeRaw(), { Authorization: "Bearer wrong-token" }))
    expect(res.status).toBe(401)
    expect(createAfterglowEntry).not.toHaveBeenCalled()
  })

  test("unset AFTERGLOW_INGEST_TOKEN fails closed (503)", async () => {
    delete process.env.AFTERGLOW_INGEST_TOKEN
    const res = await ingest(ingestRequest(envelopeRaw()))
    expect(res.status).toBe(503)
    expect(createAfterglowEntry).not.toHaveBeenCalled()
  })
})

describe("POST /api/afterglow/ingest — stream cap + dedupe", () => {
  test("body over 200 KB → 413 and never writes", async () => {
    const huge = envelopeRaw() + "x".repeat(200 * 1024 + 50)
    const res = await ingest(ingestRequest(huge))
    expect(res.status).toBe(413)
    expect(createAfterglowEntry).not.toHaveBeenCalled()
    expect(findAfterglowEntriesByDedupeKey).not.toHaveBeenCalled()
  })

  test("existing pending dedupe updates in place (200)", async () => {
    vi.mocked(findAfterglowEntriesByDedupeKey).mockResolvedValue([
      { id: "e1", slug: "ingest-test-entry", status: "pending" } as never,
    ])
    vi.mocked(updateAfterglowEntry).mockResolvedValue({ id: "e1" } as never)

    const res = await ingest(ingestRequest(envelopeRaw()))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body).toMatchObject({ id: "e1", status: "pending", updated: true })
    expect(updateAfterglowEntry).toHaveBeenCalledTimes(1)
    expect(updateAfterglowEntry).toHaveBeenCalledWith(
      "e1",
      expect.objectContaining({ status: "pending", title: "Ingest Test Entry" }),
    )
    expect(createAfterglowEntry).not.toHaveBeenCalled()
  })

  test("dedupe hitting a published row creates a NEW pending row (201)", async () => {
    vi.mocked(findAfterglowEntriesByDedupeKey).mockResolvedValue([
      { id: "old", slug: "ingest-test-entry", status: "published" } as never,
    ])
    vi.mocked(createAfterglowEntry).mockResolvedValue({
      id: "e2",
      slug: "ingest-test-entry",
      status: "pending",
    } as never)

    const res = await ingest(ingestRequest(envelopeRaw()))
    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body).toMatchObject({ id: "e2", status: "pending", updated: false })
    expect(createAfterglowEntry).toHaveBeenCalledWith(
      expect.objectContaining({ status: "pending", slug: "ingest-test-entry" }),
    )
    expect(updateAfterglowEntry).not.toHaveBeenCalled()
  })

  test("frontmatter status: published cannot publish via ingest", async () => {
    vi.mocked(findAfterglowEntriesByDedupeKey).mockResolvedValue([])
    vi.mocked(createAfterglowEntry).mockResolvedValue({ id: "e3", slug: "x" } as never)
    const raw = envelopeRaw().replace("title: Ingest Test Entry", "title: Ingest Test Entry\nstatus: published")
    const res = await ingest(ingestRequest(raw))
    expect(res.status).toBe(201)
    expect(createAfterglowEntry).toHaveBeenCalledWith(
      expect.objectContaining({ status: "pending" }),
    )
  })
})

describe("POST /api/afterglow/[id]/upload-urls — attachment guards", () => {
  beforeEach(() => {
    vi.mocked(getAfterglowEntryById).mockResolvedValue({
      id: "e1",
      status: "pending",
      attachments: [],
    } as never)
  })

  test("rejects disallowed suffix (archive/binary) with 400", async () => {
    const res = await uploadUrls(uploadRequest({ files: [{ name: "archive.zip", size: 100, sha256: SHA }] }), ctx())
    expect(res.status).toBe(400)
    expect(createAfterglowUploadUrl).not.toHaveBeenCalled()
  })

  test("rejects files over 5 MB with 413", async () => {
    const res = await uploadUrls(
      uploadRequest({ files: [{ name: "big.md", size: 5 * 1024 * 1024 + 1, sha256: SHA }] }),
      ctx(),
    )
    expect(res.status).toBe(413)
    expect(createAfterglowUploadUrl).not.toHaveBeenCalled()
  })

  test("enforces the 250 MB trove quota with 413", async () => {
    vi.mocked(getAfterglowStorageUsage).mockResolvedValue({
      totalBytes: 250 * 1024 * 1024 - 10,
      byHash: {},
    })
    const res = await uploadUrls(
      uploadRequest({ files: [{ name: "ok.md", size: 100, sha256: SHA }] }),
      ctx(),
    )
    expect(res.status).toBe(413)
    expect(createAfterglowUploadUrl).not.toHaveBeenCalled()
  })

  test("reuses when the real Storage object already exists (no upload URL minted)", async () => {
    vi.mocked(getAfterglowStorageUsage).mockResolvedValue({
      totalBytes: 100,
      byHash: {},
    })
    vi.mocked(afterglowObjectExists).mockImplementation(
      async (path) => path === `by-hash/${SHA}/pacing.ts`,
    )
    const res = await uploadUrls(
      uploadRequest({ files: [{ name: "pacing.ts", size: 100, sha256: SHA }] }),
      ctx(),
    )
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.files[0]).toMatchObject({
      action: "reuse",
      sha256: SHA,
      path: `by-hash/${SHA}/pacing.ts`,
    })
    expect(body.files[0].uploadUrl).toBeUndefined()
    expect(createAfterglowUploadUrl).not.toHaveBeenCalled()
  })

  test("mints a signed upload URL for a new hash", async () => {
    vi.mocked(createAfterglowUploadUrl).mockResolvedValue({
      uploadUrl: "https://supabase.example/signed-upload",
      token: "signed-token",
      path: `by-hash/${SHA}/pacing.ts`,
    })
    const res = await uploadUrls(
      uploadRequest({ files: [{ name: "pacing.ts", size: 100, sha256: SHA }] }),
      ctx(),
    )
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.files[0]).toMatchObject({
      action: "upload",
      uploadUrl: "https://supabase.example/signed-upload",
      path: `by-hash/${SHA}/pacing.ts`,
    })
    expect(createAfterglowUploadUrl).toHaveBeenCalledWith(`by-hash/${SHA}/pacing.ts`)
  })

  test("upload-urls requires Bearer auth before touching the DB", async () => {
    const res = await uploadUrls(
      new Request("https://site.example/api/afterglow/e1/upload-urls", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ files: [] }),
      }),
      ctx(),
    )
    expect(res.status).toBe(401)
    expect(getAfterglowEntryById).not.toHaveBeenCalled()
  })
})

describe("POST /api/afterglow/[id]/upload-urls — same sha256, different filename", () => {
  beforeEach(() => {
    vi.mocked(getAfterglowEntryById).mockResolvedValue({
      id: "e1",
      status: "pending",
      attachments: [],
    } as never)
  })

  test("bar.ts with the same sha as an existing foo.ts is NOT treated as reusable", async () => {
    // foo.ts exists in storage and in DB usage, but bar.ts is a distinct
    // storage key (by-hash/<sha>/bar.ts) and must be uploaded.
    vi.mocked(getAfterglowStorageUsage).mockResolvedValue({
      totalBytes: 100,
      byHash: { [SHA]: { size: 100, name: "foo.ts" } },
    })
    vi.mocked(afterglowObjectExists).mockImplementation(
      async (path) => path === `by-hash/${SHA}/foo.ts`,
    )
    vi.mocked(createAfterglowUploadUrl).mockImplementation(async (path) => ({
      uploadUrl: `https://supabase.example/upload/${path}`,
      token: "signed-token",
      path,
    }))

    const res = await uploadUrls(
      uploadRequest({ files: [{ name: "bar.ts", size: 100, sha256: SHA }] }),
      ctx(),
    )
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.files[0]).toMatchObject({
      action: "upload",
      path: `by-hash/${SHA}/bar.ts`,
      uploadUrl: `https://supabase.example/upload/by-hash/${SHA}/bar.ts`,
    })
    expect(createAfterglowUploadUrl).toHaveBeenCalledWith(`by-hash/${SHA}/bar.ts`)
  })
})

describe("返景 stored attachment chain: ingest → upload-urls → confirm-attachments", () => {
  const PATH = `by-hash/${SHA}/pacing.ts`

  test("first upload is NOT persisted at ingest, gets a signed URL, then confirm verifies + writes real size", async () => {
    const stored = new Set<string>()
    vi.mocked(afterglowObjectExists).mockImplementation(async (p) => stored.has(p))
    vi.mocked(getAfterglowObjectInfo).mockImplementation(async (p) => {
      if (!stored.has(p)) return null
      return { path: p, size: 1420, createdAt: null, updatedAt: null }
    })
    vi.mocked(findAfterglowEntriesByDedupeKey).mockResolvedValue([])
    vi.mocked(createAfterglowEntry).mockResolvedValue({
      id: "e-chain",
      slug: "ingest-test-entry",
      status: "pending",
    } as never)
    vi.mocked(getAfterglowEntryById).mockResolvedValue({
      id: "e-chain",
      status: "pending",
      attachments: [],
    } as never)
    vi.mocked(createAfterglowUploadUrl).mockResolvedValue({
      uploadUrl: "https://supabase.example/signed-upload",
      token: "signed-token",
      path: PATH,
    })

    // 1) ingest with a stored attachment frontmatter — bytes do not exist yet.
    const fm = `attachments:
  - name: pacing.ts
    kind: stored
    repo_path: src/lib/pacing.ts
    size: 1420
    sha256: ${SHA}
    external_url: null`
    // envelopeRaw places `extra` right before the closing --- line.
    const fmBlock = fm + "\n"
    const ingestRes = await ingest(ingestRequest(envelopeRaw(fmBlock)))
    expect(ingestRes.status).toBe(201)
    // Unuploaded stored attachment must NOT be persisted at ingest time.
    expect(createAfterglowEntry).toHaveBeenCalledWith(
      expect.objectContaining({ attachments: [] }),
    )

    // 2) upload-urls must decide "upload" from real Storage (not DB usage) and mint a URL.
    const uploadRes = await uploadUrls(
      uploadRequest({ files: [{ name: "pacing.ts", size: 1420, sha256: SHA }] }),
      ctx("e-chain"),
    )
    expect(uploadRes.status).toBe(200)
    const uploadBody = await uploadRes.json()
    expect(uploadBody.files[0]).toMatchObject({
      action: "upload",
      path: PATH,
      uploadUrl: "https://supabase.example/signed-upload",
    })

    // 3) simulate the direct PUT to Supabase Storage, then confirm-attachments.
    stored.add(PATH)
    const confirmRes = await confirmAttachments(
      confirmRequest({
        attachments: [
          {
            name: "pacing.ts",
            kind: "stored",
            repo_path: "src/lib/pacing.ts",
            size: 1, // client lied small — real metadata size (1420) must win
            sha256: SHA,
            external_url: null,
          },
        ],
      }),
      ctx("e-chain"),
    )
    expect(confirmRes.status).toBe(200)
    const confirmBody = await confirmRes.json()
    expect(confirmBody.attachments[0]).toMatchObject({
      name: "pacing.ts",
      kind: "stored",
      size: 1420,
    })
    expect(updateAfterglowEntry).toHaveBeenCalledWith(
      "e-chain",
      expect.objectContaining({
        attachments: [expect.objectContaining({ name: "pacing.ts", kind: "stored", size: 1420 })],
      }),
    )
  })

  test("confirm-attachments rejects a stored object larger than 5 MB even if declared size is small", async () => {
    vi.mocked(getAfterglowEntryById).mockResolvedValue({
      id: "e1",
      status: "pending",
      attachments: [],
    } as never)
    vi.mocked(getAfterglowObjectInfo).mockResolvedValue({
      path: `by-hash/${SHA}/big.md`,
      size: 5 * 1024 * 1024 + 1,
      createdAt: null,
      updatedAt: null,
    })

    const res = await confirmAttachments(
      confirmRequest({
        attachments: [
          {
            name: "big.md",
            kind: "stored",
            repo_path: "big.md",
            size: 10,
            sha256: SHA,
            external_url: null,
          },
        ],
      }),
      ctx(),
    )
    expect(res.status).toBe(413)
    expect(updateAfterglowEntry).not.toHaveBeenCalled()
  })

  test("confirm-attachments enforces the 10 MB per-entry and 250 MB trove quotas on real sizes", async () => {
    vi.mocked(getAfterglowEntryById).mockResolvedValue({
      id: "e1",
      status: "pending",
      attachments: [],
    } as never)
    const big = 4 * 1024 * 1024
    vi.mocked(getAfterglowObjectInfo).mockImplementation(async (p) => ({
      path: p,
      size: big,
      createdAt: null,
      updatedAt: null,
    }))
    const att = (name: string) => ({
      name,
      kind: "stored",
      repo_path: name,
      size: 10,
      sha256: SHA,
      external_url: null,
    })
    // Three 4 MB objects declared as 10 bytes each → real 12 MB > 10 MB entry cap.
    const entryRes = await confirmAttachments(
      confirmRequest({ attachments: [att("a.md"), att("b.md"), att("c.md")] }),
      ctx(),
    )
    expect(entryRes.status).toBe(413)

    // One 4 MB object with the trove only 1 MB under the 250 MB quota → 413.
    vi.mocked(getAfterglowStorageUsage).mockResolvedValue({
      totalBytes: 250 * 1024 * 1024 - 1024 * 1024,
      byHash: {},
    })
    const troveRes = await confirmAttachments(
      confirmRequest({ attachments: [att("a.md")] }),
      ctx(),
    )
    expect(troveRes.status).toBe(413)
    expect(updateAfterglowEntry).not.toHaveBeenCalled()
  })
})

describe("POST /api/afterglow/ingest — DB-backed admin-generated key (Threadsave-style)", () => {
  const DB_TOKEN = "db-generated-skill-token-0123456789abcdef"

  function mockSuccessfulCreate() {
    vi.mocked(findAfterglowEntriesByDedupeKey).mockResolvedValue([])
    vi.mocked(createAfterglowEntry).mockResolvedValue({
      id: "e-dbkey",
      slug: "ingest-test-entry",
      status: "pending",
    } as never)
  }

  test("active DB key hash (sha256) accepts matching token even when env is unset", async () => {
    delete process.env.AFTERGLOW_INGEST_TOKEN
    vi.mocked(getAfterglowIngestKeyHash).mockResolvedValue(sha256Hex(DB_TOKEN))
    mockSuccessfulCreate()

    const res = await ingest(ingestRequest(envelopeRaw(), { Authorization: `Bearer ${DB_TOKEN}` }))
    expect(res.status).toBe(201)
    expect(createAfterglowEntry).toHaveBeenCalled()
  })

  test("wrong token against active DB key → 401", async () => {
    delete process.env.AFTERGLOW_INGEST_TOKEN
    vi.mocked(getAfterglowIngestKeyHash).mockResolvedValue(sha256Hex(DB_TOKEN))
    const res = await ingest(ingestRequest(envelopeRaw(), { Authorization: "Bearer wrong" }))
    expect(res.status).toBe(401)
    expect(createAfterglowEntry).not.toHaveBeenCalled()
  })

  test("active DB key takes precedence: the env fallback token is rejected while a DB key exists", async () => {
    process.env.AFTERGLOW_INGEST_TOKEN = TOKEN
    vi.mocked(getAfterglowIngestKeyHash).mockResolvedValue(sha256Hex(DB_TOKEN))
    const res = await ingest(ingestRequest(envelopeRaw(), { Authorization: `Bearer ${TOKEN}` }))
    expect(res.status).toBe(401)
    expect(createAfterglowEntry).not.toHaveBeenCalled()
  })

  test("revoked (null DB key) + no env token fails closed with 503", async () => {
    delete process.env.AFTERGLOW_INGEST_TOKEN
    vi.mocked(getAfterglowIngestKeyHash).mockResolvedValue(null)
    const res = await ingest(ingestRequest(envelopeRaw()))
    expect(res.status).toBe(503)
  })
})

describe("返景 cover (展示面) persistence", () => {
  const COVER_SHA = "a".repeat(64)
  const POSTER_SHA = "b".repeat(64)

  test("ingest persists cover_name / cover_poster_name from the envelope", async () => {
    vi.mocked(findAfterglowEntriesByDedupeKey).mockResolvedValue([])
    vi.mocked(createAfterglowEntry).mockResolvedValue({
      id: "e-cover",
      slug: "ingest-test-entry",
      status: "pending",
    } as never)
    const extra = `cover: cover.png
cover_poster: poster.png
attachments:
  - name: cover.png
    kind: stored
    repo_path: shots/cover.png
    size: 100
    sha256: ${COVER_SHA}
    external_url: null
  - name: poster.png
    kind: stored
    repo_path: shots/poster.png
    size: 100
    sha256: ${POSTER_SHA}
    external_url: null
`
    const res = await ingest(ingestRequest(envelopeRaw(extra)))
    expect(res.status).toBe(201)
    expect(createAfterglowEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        cover_name: "cover.png",
        cover_poster_name: "poster.png",
        // bytes not uploaded yet → attachments list stays empty at ingest
        attachments: [],
      }),
    )
  })

  test("confirm-attachments drops a cover that downgraded to a pointer", async () => {
    vi.mocked(getAfterglowEntryById).mockResolvedValue({
      id: "e1",
      status: "pending",
      attachments: [],
      cover_name: "cover.png",
      cover_poster_name: "poster.png",
    } as never)
    const res = await confirmAttachments(
      confirmRequest({
        attachments: [
          {
            name: "cover.png",
            kind: "pointer",
            repo_path: "shots/cover.png",
            size: 9000000,
            sha256: COVER_SHA,
            external_url: null,
          },
        ],
      }),
      ctx(),
    )
    expect(res.status).toBe(200)
    expect(updateAfterglowEntry).toHaveBeenCalledWith(
      "e1",
      expect.objectContaining({ cover_name: null, cover_poster_name: null }),
    )
  })

  test("confirm-attachments keeps a cover that is a verified stored image", async () => {
    vi.mocked(getAfterglowEntryById).mockResolvedValue({
      id: "e1",
      status: "pending",
      attachments: [],
      cover_name: "cover.png",
      cover_poster_name: null,
    } as never)
    vi.mocked(getAfterglowObjectInfo).mockResolvedValue({
      path: `by-hash/${COVER_SHA}/cover.png`,
      size: 1200,
      createdAt: null,
      updatedAt: null,
    })
    const res = await confirmAttachments(
      confirmRequest({
        attachments: [
          {
            name: "cover.png",
            kind: "stored",
            repo_path: "shots/cover.png",
            size: 1,
            sha256: COVER_SHA,
            external_url: null,
          },
        ],
      }),
      ctx(),
    )
    expect(res.status).toBe(200)
    expect(updateAfterglowEntry).toHaveBeenCalledWith(
      "e1",
      expect.objectContaining({ cover_name: "cover.png", cover_poster_name: null }),
    )
  })
})
