import { getPublishedAfterglowEntries, type AfterglowEntry } from "@/lib/db/afterglow"

// Public read of published 返景 (afterglow) entries.
// Service-client read with an explicit status='published' filter; the table's
// RLS is enabled with ZERO anon/authenticated policies as defence-in-depth.
// toPublicShape strips body_markdown, dedupe_key and any internal storage keys,
// and validates external URLs to https:// only.
export const runtime = "nodejs"

export function safeHttpsUrl(value: string | null | undefined): string | null {
  if (!value || typeof value !== "string") return null
  const s = value.trim()
  if (!s) return null
  try {
    const u = new URL(s)
    if (u.protocol !== "https:") return null
    return u.toString()
  } catch {
    return null
  }
}

export function safeRemoteHost(value: string | null | undefined): string | null {
  if (!value || typeof value !== "string") return null
  const s = value.trim()
  if (!/^[A-Za-z0-9.-]+(\/[A-Za-z0-9._-]+)+$/.test(s)) return null
  return s
}

function safeCommit(value: string | null | undefined): string | null {
  if (!value || typeof value !== "string") return null
  const s = value.trim()
  return /^[0-9a-fA-F]{7,64}$/.test(s) ? s : null
}

export function toPublicShape(entry: AfterglowEntry) {
  return {
    id: entry.id,
    slug: entry.slug,
    title: entry.title,
    kind: entry.kind,
    summary: entry.summary,
    holdType: entry.hold_type,
    holdReason: entry.hold_reason,
    project: entry.project_name,
    projectSlug: entry.project_slug,
    remote: safeRemoteHost(entry.project_remote),
    version: entry.git_version,
    commit: safeCommit(entry.git_commit),
    branch: entry.git_branch,
    dirty: entry.git_dirty,
    date: entry.crystallised_at,
    harness: entry.harness,
    promptRef: entry.prompt_ref,
    tags: Array.isArray(entry.tags) ? entry.tags : [],
    bodyHtml: entry.body_html,
    attachments: (Array.isArray(entry.attachments) ? entry.attachments : []).map(
      (a) => ({
        name: a.name,
        kind: a.kind,
        repoPath: a.repo_path ?? null,
        size: a.size ?? 0,
        sha256: a.sha256 ?? "",
        externalUrl: safeHttpsUrl(a.external_url),
      }),
    ),
  }
}

export async function GET() {
  try {
    const entries = await getPublishedAfterglowEntries()
    return Response.json({ entries: entries.map(toPublicShape) })
  } catch {
    // Graceful degradation before the migration is applied: empty room.
    return Response.json({ entries: [] })
  }
}
