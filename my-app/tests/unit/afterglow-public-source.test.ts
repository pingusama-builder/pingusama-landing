import { describe, expect, test } from "vitest"
import { toPublicShape, safeHttpsUrl } from "@/app/api/afterglow-entries/route"
import type { AfterglowEntry } from "@/lib/db/afterglow"

// Pins the public 返景 payload contract:
//   - status is guaranteed by the DB reader (getPublishedAfterglowEntries);
//   - toPublicShape NEVER ships body_markdown, dedupe_key, or internal storage
//     keys (an attachment's extra storage_path / bucket fields are stripped);
//   - non-https:// URLs (javascript:, data:, http:) are stripped to null.

function makeEntry(overrides: Partial<AfterglowEntry> = {}): AfterglowEntry {
  return {
    id: "e1",
    slug: "mistral-429-pacing",
    title: "Mistral 429 請求節流",
    kind: "code",
    summary: "每個 key 加最小請求間隔 1100ms。",
    hold_type: "blocked",
    hold_reason: "待更高 tier 配額。",
    project_slug: "vndb-finder",
    project_name: "vndb-finder",
    project_remote: "github.com/robin/vndb-finder",
    git_version: "v0.8.2-14-g3fa91c2",
    git_commit: "3fa91c2e7b04c18a9d2f1108a4b7e6c512349abc",
    git_branch: "feat/rate-pacing",
    git_dirty: false,
    crystallised_at: "2026-12-13T13:40:00.000Z",
    harness: "Claude Code",
    prompt_ref: "q7-pacing",
    tags: ["mistral", "rate-limit"],
    body_markdown: "SECRET RAW MARKDOWN",
    body_html: "<p>sanitized body</p>",
    attachments: [
      {
        name: "pacing.ts",
        kind: "stored",
        repo_path: "src/lib/pacing.ts",
        size: 1420,
        sha256: "9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e",
        external_url: null,
        // Simulate leaked internal keys if a future row ever carried them.
        storage_path: "by-hash/abc/pacing.ts",
        bucket: "afterglow-files",
      } as never,
    ],
    status: "published",
    sort_order: 0,
    dedupe_key: "SECRET_DEDUPE_KEY",
    created_at: "2026-12-13T13:40:00.000Z",
    updated_at: "2026-12-13T13:40:00.000Z",
    ...overrides,
  }
}

describe("toPublicShape (public 返景 shape)", () => {
  test("strips body_markdown, dedupe_key and internal storage keys", () => {
    const out = toPublicShape(makeEntry())
    const serialized = JSON.stringify(out)
    expect(serialized).not.toContain("SECRET RAW MARKDOWN")
    expect(serialized).not.toContain("SECRET_DEDUPE_KEY")
    expect(serialized).not.toContain("storage_path")
    expect(serialized).not.toContain("bucket")
    expect(out).not.toHaveProperty("body_markdown")
    expect(out).not.toHaveProperty("dedupe_key")
    expect(out.attachments[0]).toEqual({
      name: "pacing.ts",
      kind: "stored",
      repoPath: "src/lib/pacing.ts",
      size: 1420,
      sha256: "9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e",
      externalUrl: null,
    })
  })

  test("keeps server-sanitized body_html and exposes camelCase metadata", () => {
    const out = toPublicShape(makeEntry())
    expect(out.bodyHtml).toBe("<p>sanitized body</p>")
    expect(out.holdType).toBe("blocked")
    expect(out.holdReason).toBe("待更高 tier 配額。")
    expect(out.project).toBe("vndb-finder")
    expect(out.remote).toBe("github.com/robin/vndb-finder")
    expect(out.commit).toBe("3fa91c2e7b04c18a9d2f1108a4b7e6c512349abc")
    expect(out.version).toBe("v0.8.2-14-g3fa91c2")
    expect(out.promptRef).toBe("q7-pacing")
    expect(out.date).toBe("2026-12-13T13:40:00.000Z")
  })

  test("strips non-https URLs (javascript:, data:, http:, invalid)", () => {
    expect(safeHttpsUrl("javascript:alert(1)")).toBeNull()
    expect(safeHttpsUrl("data:text/html,<script>alert(1)</script>")).toBeNull()
    expect(safeHttpsUrl("http://example.com/x")).toBeNull()
    expect(safeHttpsUrl("not a url")).toBeNull()
    expect(safeHttpsUrl("https://github.com/robin/repo/releases/tag/v1")).toBe(
      "https://github.com/robin/repo/releases/tag/v1",
    )

    const entry = makeEntry({
      project_remote: "javascript:alert(1)",
      git_commit: "<script>alert(1)</script>",
      attachments: [
        {
          name: "big.bin",
          kind: "pointer",
          repo_path: "big.bin",
          size: 9999999,
          sha256: "9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e",
          external_url: "javascript:alert(1)",
        },
      ],
    })
    const out = toPublicShape(entry)
    expect(out.remote).toBeNull()
    expect(out.commit).toBeNull()
    expect(out.attachments[0].externalUrl).toBeNull()
    expect(JSON.stringify(out)).not.toContain("javascript:")
  })

  test("keeps https external_url for pointer attachments", () => {
    const entry = makeEntry({
      attachments: [
        {
          name: "video.mp4",
          kind: "pointer",
          repo_path: "media/video.mp4",
          size: 50_000_000,
          sha256: "9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e",
          external_url: "https://github.com/robin/repo/releases/download/v1/video.mp4",
        },
      ],
    })
    const out = toPublicShape(entry)
    expect(out.attachments[0].externalUrl).toBe(
      "https://github.com/robin/repo/releases/download/v1/video.mp4",
    )
  })
})
