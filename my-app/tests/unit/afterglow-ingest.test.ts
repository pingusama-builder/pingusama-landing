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
}))

vi.mock("@/lib/afterglow/storage", () => ({
  createAfterglowUploadUrl: vi.fn(),
  afterglowObjectExists: vi.fn(),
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
} from "@/lib/db/afterglow"
import { createAfterglowUploadUrl } from "@/lib/afterglow/storage"
import { POST as ingest } from "@/app/api/afterglow/ingest/route"
import { POST as uploadUrls } from "@/app/api/afterglow/[id]/upload-urls/route"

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

const ctx = (id = "e1") => ({ params: Promise.resolve({ id }) })

const prevToken = process.env.AFTERGLOW_INGEST_TOKEN

beforeEach(() => {
  vi.clearAllMocks()
  process.env.AFTERGLOW_INGEST_TOKEN = TOKEN
  vi.mocked(countRecentAfterglowWrites).mockResolvedValue(0)
  vi.mocked(recordAfterglowWrite).mockResolvedValue(undefined)
  vi.mocked(getAfterglowSlugs).mockResolvedValue([])
  vi.mocked(getAfterglowStorageUsage).mockResolvedValue({ totalBytes: 0, byHash: {} })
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

  test("reuses an existing sha256 without minting an upload URL", async () => {
    vi.mocked(getAfterglowStorageUsage).mockResolvedValue({
      totalBytes: 100,
      byHash: { [SHA]: { size: 100, name: "pacing.ts" } },
    })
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
