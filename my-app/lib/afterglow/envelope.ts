// 返景 (afterglow) — unified envelope parser + validator.
// One UTF-8 Markdown file (YAML frontmatter + Markdown body) is the single
// source format for both the external skill's on-disk file and the HTTP POST
// body. Validation rules mirror DESIGN.md §3 and §6.
//
// SECURITY: the envelope arrives from an external, untrusted repo via a bearer
// token. This module NEVER trusts the frontmatter:
//   - `status` in frontmatter is stripped/ignored — external ingest is always
//     coerced to status = 'pending' (review sandbox boundary).
//   - secret-looking strings are rejected before anything is persisted.
//   - gray-matter is only ever invoked after pinning the opening delimiter to
//     exactly `---\n` so its JS-engine auto-detection (`---js`) can never fire.
import { createHash } from "node:crypto"
import matter from "gray-matter"

export const MAX_ENVELOPE_BYTES = 200 * 1024
export const MAX_ENVELOPE_CHARS = 200 * 1024
export const MAX_SUMMARY_CHARS = 280
export const MAX_HOLD_REASON_CHARS = 160
export const MAX_TITLE_CHARS = 200

export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024
export const MAX_ENTRY_ATTACHMENT_BYTES = 10 * 1024 * 1024
export const MAX_TOTAL_STORAGE_BYTES = 250 * 1024 * 1024

export const AFTERGLOW_KINDS = ["code", "proposal", "file", "note"] as const
export const AFTERGLOW_HOLD_TYPES = ["blocked", "steeping", "settled"] as const
export const AFTERGLOW_STATUSES = ["pending", "published", "archived"] as const

export type AfterglowKind = (typeof AFTERGLOW_KINDS)[number]
export type AfterglowHoldType = (typeof AFTERGLOW_HOLD_TYPES)[number]
export type AfterglowStatus = (typeof AFTERGLOW_STATUSES)[number]

export const ATTACHMENT_SUFFIX_ALLOWLIST = [
  ".md",
  ".txt",
  ".ts",
  ".tsx",
  ".js",
  ".mjs",
  ".py",
  ".sql",
  ".json",
  ".yaml",
  ".toml",
  ".css",
  ".html",
  ".diff",
  ".patch",
  ".csv",
  ".svg",
  ".png",
  ".webp",
  ".jpg",
  ".gif",
  ".pdf",
] as const

// Display-face (cover) images: a subset of the attachment allowlist that can
// be rendered inline in an <img> on the public 返景 room (browsers never run
// scripts inside <img src> for SVG either).
export const COVER_SUFFIX_ALLOWLIST = [".png", ".jpg", ".webp", ".gif", ".svg"] as const

export class EnvelopeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "EnvelopeError"
  }
}

// ── Secret scan (shared by the server validator and the skill CLI) ──────────
// Patterns are intentionally conservative: any hit aborts the ingest.
export const SECRET_PATTERNS: { name: string; re: RegExp }[] = [
  { name: "api-key sk-…", re: /sk-[A-Za-z0-9]{20,}/ },
  { name: "SUPABASE_SERVICE_ROLE_KEY", re: /SUPABASE_SERVICE_ROLE_KEY/ },
  { name: "AFTERGLOW_INGEST_TOKEN", re: /AFTERGLOW_INGEST_TOKEN/ },
  { name: "private key block", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: "JWT", re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
]

export function findSecret(text: string): string | null {
  for (const p of SECRET_PATTERNS) {
    if (p.re.test(text)) return p.name
  }
  return null
}

export function assertNoSecrets(text: string): void {
  const hit = findSecret(text)
  if (hit) {
    throw new EnvelopeError(
      `Secret pattern detected (${hit}) — refusing to ingest. Remove the secret and retry.`,
    )
  }
}

// ── Attachment helpers ───────────────────────────────────────────────────────
export function isAllowedAttachmentName(name: string): boolean {
  const lower = name.toLowerCase()
  return ATTACHMENT_SUFFIX_ALLOWLIST.some((s) => lower.endsWith(s))
}

export function isCoverImageName(name: string): boolean {
  const lower = name.toLowerCase()
  return COVER_SUFFIX_ALLOWLIST.some((s) => lower.endsWith(s))
}

export function isSafeAttachmentName(name: string): boolean {
  if (!name || name.length > 200) return false
  if (name.includes("/") || name.includes("\\") || name.includes("..")) return false
  if (/[\u0000-\u001f\u007f?%#]/.test(name)) return false
  return true
}

/** Filename component used inside the content-addressed storage key. */
export function safeAttachmentName(name: string): string {
  const cleaned = name
    .replace(/[^A-Za-z0-9._-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+|[-]+$/g, "")
  return cleaned || "file"
}

export function attachmentStoragePath(sha256: string, name: string): string {
  return `by-hash/${sha256.toLowerCase()}/${safeAttachmentName(name)}`
}

// ── Envelope types ───────────────────────────────────────────────────────────
export interface ParsedAttachment {
  name: string
  kind: "stored" | "pointer"
  repo_path: string | null
  size: number
  sha256: string
  external_url: string | null
}

export interface ParsedAfterglowEnvelope {
  title: string
  kind: AfterglowKind
  summary: string
  hold_type: AfterglowHoldType
  hold_reason: string | null
  project_slug: string
  project_name: string
  project_remote: string | null
  git_version: string
  git_commit: string | null
  git_branch: string | null
  git_dirty: boolean
  crystallised_at: string
  harness: string | null
  prompt_ref: string | null
  tags: string[]
  body_markdown: string
  attachments: ParsedAttachment[]
  cover_name: string | null
  cover_poster_name: string | null
  // Always "pending" — frontmatter cannot influence review status.
  status: "pending"
  dedupe_key: string
}

type Data = Record<string, unknown>

function isObj(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v)
}

function cpLen(s: string): number {
  return Array.from(s).length
}

function trimStr(v: unknown): string {
  return typeof v === "string" ? v.trim() : ""
}

/** Project slug used in the dedupe key. Deterministic for any project name
 *  (including CJK names, which sanitize to an empty ASCII slug — hashed). */
export function projectSlugify(name: string): string {
  const ascii = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
  if (ascii) return ascii
  return `p-${createHash("sha256").update(name.trim()).digest("hex").slice(0, 8)}`
}

/** Normalize a git remote into `host/owner/repo`, stripping any embedded
 *  user:token@ credentials and trailing `.git`. Returns null if unusable. */
export function normalizeProjectRemote(input: unknown): string | null {
  if (typeof input !== "string") return null
  let s = input.trim()
  if (!s) return null
  // scp-like git@host:owner/repo(.git)
  const scp = /^(?:[^@\s/]+@)?([A-Za-z0-9.-]+):([^\s]+)$/.exec(s)
  if (scp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    s = `${scp[1]}/${scp[2]}`
  } else {
    // scheme://user:token@host/path?query#frag
    s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
    s = s.replace(/^[^@/]+@/, "")
    s = s.replace(/[?#].*$/, "")
  }
  s = s.replace(/\.git$/i, "").replace(/\/+$/, "")
  if (!/^[A-Za-z0-9.-]+(\/[A-Za-z0-9._-]+)+$/.test(s)) return null
  return s
}

export function computeDedupeKey(input: {
  projectSlug: string
  gitCommit: string | null
  title: string
}): string {
  return createHash("sha256")
    .update(`${input.projectSlug}:${input.gitCommit ?? "none"}:${input.title}`)
    .digest("hex")
}

function assertHttpsUrl(value: unknown, label: string): string | null {
  if (value == null || value === "") return null
  if (typeof value !== "string") throw new EnvelopeError(`${label} must be a string`)
  const s = value.trim()
  if (!s) return null
  let u: URL
  try {
    u = new URL(s)
  } catch {
    throw new EnvelopeError(`${label} must be a valid https:// URL`)
  }
  if (u.protocol !== "https:") {
    throw new EnvelopeError(`${label} must use https:// only`)
  }
  return u.toString()
}

export function validateAttachmentList(raw: unknown): ParsedAttachment[] {
  if (raw == null) return []
  if (!Array.isArray(raw)) throw new EnvelopeError("attachments must be a list")
  if (raw.length > 50) throw new EnvelopeError("Too many attachments (max 50)")
  const out: ParsedAttachment[] = []
  let storedTotal = 0
  for (const item of raw) {
    if (!isObj(item)) throw new EnvelopeError("Each attachment must be an object")
    const name = trimStr(item.name)
    if (!isSafeAttachmentName(name)) {
      throw new EnvelopeError(`Invalid attachment name: "${name}"`)
    }
    const kindRaw = item.kind == null ? "stored" : trimStr(item.kind)
    if (kindRaw !== "stored" && kindRaw !== "pointer") {
      throw new EnvelopeError(`Attachment "${name}": kind must be stored or pointer`)
    }
    const kind = kindRaw as "stored" | "pointer"
    const size = item.size
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) {
      throw new EnvelopeError(`Attachment "${name}": size must be a non-negative integer`)
    }
    const shaRaw = trimStr(item.sha256).toLowerCase()
    if (!/^[a-f0-9]{64}$/.test(shaRaw)) {
      throw new EnvelopeError(`Attachment "${name}": sha256 must be 64 hex characters`)
    }
    if (kind === "stored") {
      if (!isAllowedAttachmentName(name)) {
        throw new EnvelopeError(
          `Attachment "${name}": file type not allowed — use a pointer attachment instead`,
        )
      }
      if (size > MAX_ATTACHMENT_BYTES) {
        throw new EnvelopeError(
          `Attachment "${name}": stored file exceeds the 5 MB limit — use a pointer attachment`,
        )
      }
      storedTotal += size
      if (storedTotal > MAX_ENTRY_ATTACHMENT_BYTES) {
        throw new EnvelopeError("Stored attachments exceed the 10 MB per-entry limit")
      }
    }
    const repoPath = item.repo_path == null ? null : trimStr(item.repo_path) || null
    const externalUrl = kind === "pointer" ? assertHttpsUrl(item.external_url, `Attachment "${name}" external_url`) : null
    if (kind === "pointer" && !repoPath && !externalUrl) {
      throw new EnvelopeError(
        `Attachment "${name}": pointer attachments need a repo_path or an https:// external_url`,
      )
    }
    out.push({
      name,
      kind,
      repo_path: repoPath,
      size,
      sha256: shaRaw,
      external_url: externalUrl,
    })
  }
  return out
}

/**
 * A cover (展示面) must name one of the entry's own STORED attachments and be
 * an image suffix. `cover_poster` is an optional still image used under
 * prefers-reduced-motion when the cover itself is animated (GIF/animated WebP).
 */
export function validateCoverNames(
  attachments: ReadonlyArray<{ name: string; kind: string }>,
  coverName: string | null,
  coverPosterName: string | null,
): void {
  if (!coverName) {
    if (coverPosterName) {
      throw new EnvelopeError("cover_poster requires a cover")
    }
    return
  }
  const check = (name: string, label: string) => {
    const att = attachments.find((a) => a.name === name)
    if (!att) throw new EnvelopeError(`${label} "${name}" must match an attachment`)
    if (att.kind !== "stored") {
      throw new EnvelopeError(`${label} "${name}" must be a stored attachment`)
    }
    if (!isCoverImageName(name)) {
      throw new EnvelopeError(
        `${label} "${name}" must be an image (${COVER_SUFFIX_ALLOWLIST.join(" ")})`,
      )
    }
  }
  check(coverName, "cover")
  if (coverPosterName) check(coverPosterName, "cover_poster")
}

function parseTags(raw: unknown): string[] {
  if (raw == null) return []
  if (!Array.isArray(raw)) throw new EnvelopeError("tags must be a list")
  const out: string[] = []
  for (const t of raw) {
    if (typeof t !== "string") throw new EnvelopeError("tags must be strings")
    const s = t.trim()
    if (!s) continue
    if (cpLen(s) > 60) throw new EnvelopeError("tag too long (max 60 chars)")
    out.push(s)
  }
  if (out.length > 30) throw new EnvelopeError("Too many tags (max 30)")
  return out
}

/**
 * Parse and validate an .afterglow.md envelope. Throws EnvelopeError on any
 * invalid input. Always returns status: "pending".
 */
export function parseAfterglowEnvelope(raw: string): ParsedAfterglowEnvelope {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new EnvelopeError("Empty envelope")
  }
  if (Buffer.byteLength(raw, "utf8") > MAX_ENVELOPE_BYTES) {
    throw new EnvelopeError("Envelope exceeds the 200 KB limit")
  }
  // Pin the opening delimiter: exactly `---` followed by a newline, so
  // gray-matter's JS-engine detection (`---js`) can never be triggered.
  if (!/^---\r?\n/.test(raw)) {
    throw new EnvelopeError("Envelope must start with a `---` YAML frontmatter block")
  }
  // Scan the WHOLE raw envelope (frontmatter + body) before anything else.
  assertNoSecrets(raw)

  let parsed: { data: unknown; content: string }
  try {
    parsed = matter(raw, { language: "yaml" }) as { data: unknown; content: string }
  } catch {
    throw new EnvelopeError("Invalid YAML frontmatter")
  }
  if (!isObj(parsed.data)) throw new EnvelopeError("Frontmatter must be a YAML mapping")
  const data: Data = parsed.data

  if (data.afterglow !== 1) {
    throw new EnvelopeError("Unsupported envelope version (expected `afterglow: 1`)")
  }

  const title = trimStr(data.title)
  if (!title) throw new EnvelopeError("title is required")
  if (cpLen(title) > MAX_TITLE_CHARS) throw new EnvelopeError("title too long (max 200 chars)")

  const kindRaw = trimStr(data.kind)
  if (!AFTERGLOW_KINDS.includes(kindRaw as AfterglowKind)) {
    throw new EnvelopeError("kind must be one of code | proposal | file | note")
  }
  const kind = kindRaw as AfterglowKind

  const summary = trimStr(data.summary)
  if (!summary) throw new EnvelopeError("summary is required")
  if (cpLen(summary) > MAX_SUMMARY_CHARS) {
    throw new EnvelopeError(`summary too long (max ${MAX_SUMMARY_CHARS} chars)`)
  }

  if (!isObj(data.hold)) throw new EnvelopeError("hold is required (type + reason)")
  const holdTypeRaw = trimStr(data.hold.type)
  if (!AFTERGLOW_HOLD_TYPES.includes(holdTypeRaw as AfterglowHoldType)) {
    throw new EnvelopeError("hold.type must be one of blocked | steeping | settled")
  }
  const holdType = holdTypeRaw as AfterglowHoldType
  const holdReasonRaw = trimStr(data.hold.reason)
  if (holdType === "blocked" || holdType === "steeping") {
    if (!holdReasonRaw) {
      throw new EnvelopeError(`hold.reason is required when hold.type is ${holdType}`)
    }
  }
  if (holdReasonRaw && cpLen(holdReasonRaw) > MAX_HOLD_REASON_CHARS) {
    throw new EnvelopeError(`hold.reason too long (max ${MAX_HOLD_REASON_CHARS} chars)`)
  }
  const holdReason = holdReasonRaw || null

  if (!isObj(data.project)) throw new EnvelopeError("project is required (name)")
  const projectName = trimStr(data.project.name)
  if (!projectName) throw new EnvelopeError("project.name is required")
  if (cpLen(projectName) > 120) throw new EnvelopeError("project.name too long")
  const projectRemote = normalizeProjectRemote(data.project.remote)
  const projectSlug = projectSlugify(projectName)

  const git = isObj(data.git) ? data.git : {}
  const gitVersion = trimStr(git.version) || "unversioned"
  if (cpLen(gitVersion) > 120) throw new EnvelopeError("git.version too long")
  const gitCommit = trimStr(git.commit) || null
  if (gitCommit && cpLen(gitCommit) > 80) throw new EnvelopeError("git.commit too long")
  const gitBranch = trimStr(git.branch) || null
  if (gitBranch && cpLen(gitBranch) > 200) throw new EnvelopeError("git.branch too long")
  const gitDirty = git.dirty === true

  // js-yaml parses an unquoted ISO timestamp into a Date object; accept both.
  const dateRaw =
    data.date instanceof Date && Number.isFinite(data.date.getTime())
      ? data.date.toISOString()
      : trimStr(data.date)
  if (!dateRaw) throw new EnvelopeError("date is required (ISO-8601)")
  const dateMs = Date.parse(dateRaw)
  if (!Number.isFinite(dateMs)) throw new EnvelopeError("date must be a valid ISO-8601 timestamp")
  const crystallisedAt = new Date(dateMs).toISOString()

  const harness = trimStr(data.harness) || null
  if (harness && cpLen(harness) > 80) throw new EnvelopeError("harness too long")
  const promptRef = trimStr(data.prompt_ref) || null
  if (promptRef && cpLen(promptRef) > 120) throw new EnvelopeError("prompt_ref too long")

  const tags = parseTags(data.tags)
  const attachments = validateAttachmentList(data.attachments)
  const coverName = trimStr(data.cover) || null
  const coverPosterName = trimStr(data.cover_poster) || null
  if (coverName && cpLen(coverName) > 200) throw new EnvelopeError("cover name too long")
  if (coverPosterName && cpLen(coverPosterName) > 200) {
    throw new EnvelopeError("cover_poster name too long")
  }
  validateCoverNames(attachments, coverName, coverPosterName)

  const bodyMarkdown = (parsed.content ?? "").trim()
  if (Buffer.byteLength(bodyMarkdown, "utf8") > MAX_ENVELOPE_BYTES) {
    throw new EnvelopeError("Body exceeds the 200 KB limit")
  }

  return {
    title,
    kind,
    summary,
    hold_type: holdType,
    hold_reason: holdReason,
    project_slug: projectSlug,
    project_name: projectName,
    project_remote: projectRemote,
    git_version: gitVersion,
    git_commit: gitCommit,
    git_branch: gitBranch,
    git_dirty: gitDirty,
    crystallised_at: crystallisedAt,
    harness,
    prompt_ref: promptRef,
    tags,
    body_markdown: bodyMarkdown,
    attachments,
    cover_name: coverName,
    cover_poster_name: coverPosterName,
    // Frontmatter `status` is deliberately ignored: external ingest is always
    // created/updated as pending for admin review.
    status: "pending",
    dedupe_key: computeDedupeKey({
      projectSlug,
      gitCommit,
      title,
    }),
  }
}
