import { describe, expect, test } from "vitest"
import {
  MAX_ENVELOPE_BYTES,
  computeDedupeKey,
  parseAfterglowEnvelope,
  EnvelopeError,
} from "@/lib/afterglow/envelope"

function envelope(overrides: {
  frontmatter?: string
  body?: string
} = {}): string {
  const fm = overrides.frontmatter ?? `afterglow: 1
title: Mistral 429 請求節流
kind: code
summary: >
  每個 key 加最小請求間隔 1100ms，遇 429 按 retry-after 退避；
  本地連續 200 次請求零失敗，毋須另設佇列。
hold:
  type: blocked
  reason: >
    待官方批出更高 tier 配額；目前單 key 節流雖穩，全庫十萬條重抓仍需 30 小時，暫停全量同步。
project:
  name: vndb-finder
  remote: github.com/robin/vndb-finder
git:
  version: v0.8.2-14-g3fa91c2
  commit: 3fa91c2e7b04c18a9d2f1108a4b7e6c512349abc
  branch: feat/rate-pacing
  dirty: false
date: 2026-12-13T21:40:00+08:00
harness: Claude Code
prompt_ref: q7-pacing
tags: [mistral, rate-limit]
attachments:
  - name: pacing.ts
    kind: stored
    repo_path: src/lib/pacing.ts
    size: 1420
    sha256: 9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e
    external_url: null`
  const body = overrides.body ?? "根源在每分鐘請求數上限，而非 token 用量。"
  return `---\n${fm}\n---\n\n${body}\n`
}

describe("afterglow envelope parser", () => {
  test("parses a valid envelope into normalized fields", () => {
    const env = parseAfterglowEnvelope(envelope())
    expect(env.title).toBe("Mistral 429 請求節流")
    expect(env.kind).toBe("code")
    expect(env.summary).toContain("1100ms")
    expect(env.hold_type).toBe("blocked")
    expect(env.hold_reason).toContain("tier 配額")
    expect(env.project_slug).toBe("vndb-finder")
    expect(env.project_name).toBe("vndb-finder")
    expect(env.project_remote).toBe("github.com/robin/vndb-finder")
    expect(env.git_version).toBe("v0.8.2-14-g3fa91c2")
    expect(env.git_commit).toBe("3fa91c2e7b04c18a9d2f1108a4b7e6c512349abc")
    expect(env.git_branch).toBe("feat/rate-pacing")
    expect(env.git_dirty).toBe(false)
    expect(env.crystallised_at).toBe("2026-12-13T13:40:00.000Z")
    expect(env.harness).toBe("Claude Code")
    expect(env.prompt_ref).toBe("q7-pacing")
    expect(env.tags).toEqual(["mistral", "rate-limit"])
    expect(env.body_markdown).toBe("根源在每分鐘請求數上限，而非 token 用量。")
    expect(env.attachments).toHaveLength(1)
    expect(env.attachments[0]).toMatchObject({
      name: "pacing.ts",
      kind: "stored",
      repo_path: "src/lib/pacing.ts",
      size: 1420,
      sha256: "9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e",
      external_url: null,
    })
  })

  test("rejects blocked / steeping without hold_reason", () => {
    for (const type of ["blocked", "steeping"]) {
      const fm = `afterglow: 1
title: No reason
kind: note
summary: hello
hold:
  type: ${type}
project:
  name: demo
git:
  version: v1
date: 2026-12-13T21:40:00+08:00`
      expect(() => parseAfterglowEnvelope(envelope({ frontmatter: fm }))).toThrow(
        EnvelopeError,
      )
    }
  })

  test("accepts settled without hold_reason", () => {
    const fm = `afterglow: 1
title: Done thing
kind: note
summary: all good
hold:
  type: settled
project:
  name: demo
git:
  version: v1
date: 2026-12-13T21:40:00+08:00`
    const env = parseAfterglowEnvelope(envelope({ frontmatter: fm }))
    expect(env.hold_type).toBe("settled")
    expect(env.hold_reason).toBeNull()
  })

  test("rejects envelopes over the 200 KB cap", () => {
    const big = envelope({ body: "x".repeat(MAX_ENVELOPE_BYTES + 10) })
    expect(() => parseAfterglowEnvelope(big)).toThrow(/200 KB/)
  })

  test("rejects secret patterns in frontmatter or body", () => {
    const samples = [
      `sk-${"A".repeat(24)}`,
      "SUPABASE_SERVICE_ROLE_KEY=abc",
      "AFTERGLOW_INGEST_TOKEN=abc",
      "-----BEGIN RSA PRIVATE KEY-----",
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature",
    ]
    for (const secret of samples) {
      expect(() =>
        parseAfterglowEnvelope(envelope({ body: `leak: ${secret}` })),
      ).toThrow(/Secret pattern/)
    }
  })

  test("coerces frontmatter status: published to pending", () => {
    const fm = `afterglow: 1
title: Sneaky
kind: note
summary: tries to self-publish
status: published
hold:
  type: settled
project:
  name: demo
git:
  version: v1
date: 2026-12-13T21:40:00+08:00`
    const env = parseAfterglowEnvelope(envelope({ frontmatter: fm }))
    expect(env.status).toBe("pending")
  })

  test("dedupe_key is deterministic and matches the documented formula", () => {
    const a = parseAfterglowEnvelope(envelope())
    const b = parseAfterglowEnvelope(envelope())
    expect(a.dedupe_key).toBe(b.dedupe_key)
    expect(a.dedupe_key).toBe(
      computeDedupeKey({
        projectSlug: "vndb-finder",
        gitCommit: "3fa91c2e7b04c18a9d2f1108a4b7e6c512349abc",
        title: "Mistral 429 請求節流",
      }),
    )
    expect(a.dedupe_key).toMatch(/^[a-f0-9]{64}$/)
  })

  test("rejects non-https external_url and JS-engine frontmatter delimiters", () => {
    const fm = `afterglow: 1
title: Bad url
kind: file
summary: pointer with js url
hold:
  type: settled
project:
  name: demo
git:
  version: v1
date: 2026-12-13T21:40:00+08:00
attachments:
  - name: big.bin
    kind: pointer
    repo_path: big.bin
    size: 9999999
    sha256: 9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e
    external_url: "javascript:alert(1)"`
    expect(() => parseAfterglowEnvelope(envelope({ frontmatter: fm }))).toThrow(/https/)

    expect(() =>
      parseAfterglowEnvelope("---js\n({ evil: true })\n---\nbody"),
    ).toThrow(EnvelopeError)
  })

  test("rejects stored attachments outside the suffix allowlist or over 5 MB", () => {
    const base = (name: string, size: number) => `afterglow: 1
title: Attach
kind: file
summary: summary
hold:
  type: settled
project:
  name: demo
git:
  version: v1
date: 2026-12-13T21:40:00+08:00
attachments:
  - name: ${name}
    kind: stored
    repo_path: x
    size: ${size}
    sha256: 9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e9b1f4c8e`
    expect(() => parseAfterglowEnvelope(envelope({ frontmatter: base("evil.exe", 10) }))).toThrow(
      /not allowed/,
    )
    expect(() =>
      parseAfterglowEnvelope(envelope({ frontmatter: base("big.md", 5 * 1024 * 1024 + 1) })),
    ).toThrow(/5 MB/)
  })
})

describe("afterglow envelope cover (展示面)", () => {
  const IMG_SHA = "a1".repeat(32)
  const GIF_SHA = "b2".repeat(32)

  function coverEnvelope(extra: string): string {
    const fm = `afterglow: 1
title: Concept cards
kind: code
summary: visual prototype
hold:
  type: settled
project:
  name: demo
git:
  version: v1
date: 2026-12-13T21:40:00+08:00
attachments:
  - name: cover.png
    kind: stored
    repo_path: shots/cover.png
    size: 1200
    sha256: ${IMG_SHA}
    external_url: null
  - name: cover.gif
    kind: stored
    repo_path: shots/cover.gif
    size: 2400
    sha256: ${GIF_SHA}
    external_url: null
  - name: notes.md
    kind: stored
    repo_path: notes.md
    size: 100
    sha256: ${"c3".repeat(32)}
    external_url: null
  - name: big.png
    kind: pointer
    repo_path: shots/big.png
    size: 9000000
    sha256: ${"d4".repeat(32)}
    external_url: null
${extra}`
    return `---\n${fm}\n---\n\nBody.\n`
  }

  test("accepts a stored image cover + optional poster, and .gif attachments", () => {
    const env = parseAfterglowEnvelope(
      coverEnvelope(`cover: cover.gif
cover_poster: cover.png
`),
    )
    expect(env.cover_name).toBe("cover.gif")
    expect(env.cover_poster_name).toBe("cover.png")
    expect(env.attachments.map((a) => a.name)).toContain("cover.gif")
  })

  test("no cover → both null", () => {
    const env = parseAfterglowEnvelope(coverEnvelope(""))
    expect(env.cover_name).toBeNull()
    expect(env.cover_poster_name).toBeNull()
  })

  test("rejects a cover that is not one of the attachments", () => {
    expect(() => parseAfterglowEnvelope(coverEnvelope("cover: missing.png\n"))).toThrow(
      /must match an attachment/,
    )
  })

  test("rejects a non-image attachment as cover", () => {
    expect(() => parseAfterglowEnvelope(coverEnvelope("cover: notes.md\n"))).toThrow(
      /must be an image/,
    )
  })

  test("rejects a pointer attachment as cover", () => {
    expect(() => parseAfterglowEnvelope(coverEnvelope("cover: big.png\n"))).toThrow(
      /must be a stored attachment/,
    )
  })

  test("rejects a poster without a cover, or an invalid poster", () => {
    expect(() => parseAfterglowEnvelope(coverEnvelope("cover_poster: cover.png\n"))).toThrow(
      /cover_poster requires a cover/,
    )
    expect(() =>
      parseAfterglowEnvelope(coverEnvelope("cover: cover.png\ncover_poster: notes.md\n")),
    ).toThrow(/must be an image/)
  })
})
