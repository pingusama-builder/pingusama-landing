import {
  attachmentStoragePath,
  MAX_TOTAL_STORAGE_BYTES,
} from "@/lib/afterglow/envelope"
import {
  listAfterglowObjects,
  removeAfterglowObject,
} from "@/lib/afterglow/storage"
import {
  deleteAfterglowWriteEventsBefore,
  getAfterglowEntries,
  getAfterglowStorageUsage,
} from "@/lib/db/afterglow"

// 返景 no-cron orphan cleanup (Vercel Hobby has no cron). Two piggybacks:
//  1. `cleanupOrphanedAfterglowObjects` runs on /admin/afterglow mount —
//     deletes objects under by-hash/ that no entry references AND that are
//     older than 14 days (unconfirmed uploads / abandoned entry deletes),
//     and prunes rate-limit write events older than 7 days.
//  2. `removeUnreferencedAfterglowObjects` runs at entry-delete time — for the
//     deleted entry's stored attachments whose storage path is not referenced
//     by any remaining entry, immediately removes the storage object.

export const ORPHAN_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000
export const WRITE_EVENT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

export function formatStorageUsage(totalBytes: number): string {
  const mb = totalBytes / (1024 * 1024)
  const rounded = mb >= 10 ? Math.round(mb) : Math.round(mb * 10) / 10
  const maxMb = MAX_TOTAL_STORAGE_BYTES / (1024 * 1024)
  return `${rounded} MB / ${maxMb} MB`
}

/** Collect every storage path referenced by stored attachments across rows.
 *  Reference key = attachmentStoragePath(sha256, name), matching the actual
 *  by-hash/<sha256>/<safe_name> storage key (so same-sha different-name files
 *  are treated as distinct objects, consistent with upload/dedupe). */
export function referencedStoragePaths(
  entries: { attachments?: { kind: string; sha256?: string; name: string }[] }[],
): Set<string> {
  const referenced = new Set<string>()
  for (const entry of entries) {
    for (const att of entry.attachments ?? []) {
      if (att.kind !== "stored" || !att.sha256) continue
      referenced.add(attachmentStoragePath(att.sha256, att.name))
    }
  }
  return referenced
}

export async function cleanupOrphanedAfterglowObjects(
  now = Date.now(),
): Promise<string[]> {
  const removed: string[] = []
  // Prune old rate-limit rows (7-day retention) — independent of storage.
  try {
    const cutoffEvents = new Date(now - WRITE_EVENT_MAX_AGE_MS).toISOString()
    await deleteAfterglowWriteEventsBefore(cutoffEvents)
  } catch {
    // best-effort
  }
  try {
    const entries = await getAfterglowEntries({ limit: 5000 })
    const referenced = referencedStoragePaths(entries)
    const objects = await listAfterglowObjects()
    const cutoff = now - ORPHAN_MAX_AGE_MS
    for (const obj of objects) {
      if (referenced.has(obj.path)) continue
      const stamp = obj.updatedAt ?? obj.createdAt
      const ts = stamp ? Date.parse(stamp) : NaN
      if (!Number.isFinite(ts) || ts > cutoff) continue
      await removeAfterglowObject(obj.path)
      removed.push(obj.path)
    }
  } catch {
    return removed
  }
  return removed
}

/** Remove storage objects referenced only by a just-deleted entry. References
 *  are keyed by the full storage path (attachmentStoragePath), matching
 *  cleanupOrphanedAfterglowObjects. */
export async function removeUnreferencedAfterglowObjects(
  candidates: { sha256: string; name: string }[],
): Promise<string[]> {
  const removed: string[] = []
  try {
    const remaining = await getAfterglowEntries({ limit: 5000 })
    const stillReferenced = referencedStoragePaths(remaining)
    const seen = new Set<string>()
    for (const c of candidates) {
      if (!c.sha256) continue
      const path = attachmentStoragePath(c.sha256, c.name)
      if (seen.has(path) || stillReferenced.has(path)) continue
      seen.add(path)
      await removeAfterglowObject(path)
      removed.push(path)
    }
  } catch {
    return removed
  }
  return removed
}

export { getAfterglowStorageUsage }
