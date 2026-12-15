import { createServiceClient } from "@/lib/supabase/server"
import { attachmentStoragePath } from "@/lib/afterglow/envelope"

// 返景 attachment storage — private bucket `afterglow-files`, content-addressed
// under by-hash/<sha256>/<safe_name>. File BYTES never pass through a Vercel
// Function: the skill PUTs directly to a Supabase signed upload URL, and the
// public download route returns a 302 to a short-lived signed download URL.
// SECURITY: lib/chat/** must never import this module.

export const AFTERGLOW_BUCKET = "afterglow-files"

function getClient() {
  return createServiceClient()
}

export interface SignedUploadTarget {
  uploadUrl: string
  token: string
  path: string
}

export async function createAfterglowUploadUrl(
  path: string,
): Promise<SignedUploadTarget | null> {
  const client = getClient()
  const { data, error } = await client.storage
    .from(AFTERGLOW_BUCKET)
    .createSignedUploadUrl(path, { upsert: true })
  if (error || !data) return null
  return { uploadUrl: data.signedUrl, token: data.token, path: data.path }
}

/** Mint a short-lived signed download URL (default 300s). */
export async function createAfterglowDownloadUrl(
  path: string,
  expiresIn = 300,
): Promise<string | null> {
  const client = getClient()
  const { data, error } = await client.storage
    .from(AFTERGLOW_BUCKET)
    .createSignedUrl(path, expiresIn)
  if (error || !data?.signedUrl) return null
  return data.signedUrl
}

export interface AfterglowObjectInfo {
  path: string
  /** Actual stored byte size from Supabase object metadata (null if absent). */
  size: number | null
  createdAt: string | null
  updatedAt: string | null
}

function objectSizeOf(obj: unknown): number | null {
  const o = obj as {
    size?: unknown
    metadata?: { size?: unknown }
  }
  const raw = o.metadata?.size ?? o.size
  if (typeof raw === "number" && Number.isFinite(raw)) return raw
  if (typeof raw === "string" && raw.trim() !== "" && Number.isFinite(Number(raw))) {
    return Number(raw)
  }
  return null
}

/** Read the ACTUAL object metadata (size / timestamps) from Supabase Storage
 *  without downloading bytes. Returns null when the object is absent or the
 *  storage call fails. */
export async function getAfterglowObjectInfo(
  path: string,
): Promise<AfterglowObjectInfo | null> {
  const slash = path.lastIndexOf("/")
  if (slash <= 0) return null
  const dir = path.slice(0, slash)
  const name = path.slice(slash + 1)
  const client = getClient()
  const { data, error } = await client.storage
    .from(AFTERGLOW_BUCKET)
    .list(dir, { limit: 100, search: name })
  if (error || !data) return null
  const obj = data.find((o) => o.name === name)
  if (!obj) return null
  const meta = obj as { created_at?: string; updated_at?: string }
  return {
    path,
    size: objectSizeOf(obj),
    createdAt: meta.created_at ?? null,
    updatedAt: meta.updated_at ?? null,
  }
}

export async function afterglowObjectExists(path: string): Promise<boolean> {
  const info = await getAfterglowObjectInfo(path)
  return info !== null
}

export async function removeAfterglowObject(path: string): Promise<void> {
  const client = getClient()
  await client.storage.from(AFTERGLOW_BUCKET).remove([path])
}

export interface StoredObjectInfo {
  path: string
  createdAt: string | null
  updatedAt: string | null
}

/** Existence check for a sha256 + filename (content-addressed path). Falls
 *  back to false on any storage error so callers mint a fresh upload URL
 *  (safe direction — never silently skips an upload). */
export async function afterglowHashExists(sha256: string, name: string): Promise<boolean> {
  return afterglowObjectExists(attachmentStoragePath(sha256, name))
}

/** List all objects in the afterglow-files bucket (nested under by-hash/<sha>)
 *  for the no-cron orphan cleanup piggyback. Best-effort: returns [] on error.
 *  NOTE: the top-level offset advances ONCE per page (after every folder on
 *  that page has been walked) — never inside the folder loop. */
export async function listAfterglowObjects(): Promise<StoredObjectInfo[]> {
  const client = getClient()
  const out: StoredObjectInfo[] = []
  try {
    let offset = 0
    for (;;) {
      const { data, error } = await client.storage
        .from(AFTERGLOW_BUCKET)
        .list("by-hash", { limit: 100, offset })
      if (error || !data || data.length === 0) break
      for (const folder of data) {
        let subOffset = 0
        for (;;) {
          const sub = await client.storage
            .from(AFTERGLOW_BUCKET)
            .list(`by-hash/${folder.name}`, { limit: 100, offset: subOffset })
          if (sub.error || !sub.data || sub.data.length === 0) break
          for (const obj of sub.data) {
            const meta = obj as { created_at?: string; updated_at?: string }
            out.push({
              path: `by-hash/${folder.name}/${obj.name}`,
              createdAt: meta.created_at ?? null,
              updatedAt: meta.updated_at ?? null,
            })
          }
          subOffset += sub.data.length
          if (sub.data.length < 100) break
        }
      }
      offset += data.length
      if (data.length < 100) break
    }
  } catch {
    return []
  }
  return out
}
