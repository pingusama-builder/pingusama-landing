import { createServiceClient } from "@/lib/supabase/server"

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

export async function afterglowObjectExists(path: string): Promise<boolean> {
  const slash = path.lastIndexOf("/")
  if (slash <= 0) return false
  const dir = path.slice(0, slash)
  const name = path.slice(slash + 1)
  const client = getClient()
  const { data, error } = await client.storage
    .from(AFTERGLOW_BUCKET)
    .list(dir, { limit: 100, search: name })
  if (error || !data) return false
  return data.some((obj) => obj.name === name)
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

/** Entry-level existence check for a sha256 (used for dedupe reuse): returns
 *  true when the service client can see at least one object under the hash's
 *  prefix. Falls back to false on any storage error so callers mint a fresh
 *  upload URL (safe direction — never silently skips an upload). */
export async function afterglowHashExists(sha256: string, name: string): Promise<boolean> {
  const path = `by-hash/${sha256.toLowerCase()}/${name}`
  return afterglowObjectExists(path)
}

/** List all objects in the afterglow-files bucket (nested under by-hash/<sha>)
 *  for the no-cron orphan cleanup piggyback. Best-effort: returns [] on error. */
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
        offset += data.length
        let subOffset = 0
        for (;;) {
          const sub = await client.storage
            .from(AFTERGLOW_BUCKET)
            .list(`by-hash/${folder.name}`, { limit: 100, offset: subOffset })
          if (sub.error || !sub.data || sub.data.length === 0) break
          for (const obj of sub.data) {
            out.push({
              path: `by-hash/${folder.name}/${obj.name}`,
              createdAt: (obj as { created_at?: string }).created_at ?? null,
              updatedAt: (obj as { updated_at?: string }).updated_at ?? null,
            })
          }
          subOffset += sub.data.length
          if (sub.data.length < 100) break
        }
        if (data.length < 100) break
      }
      if (data.length < 100) break
    }
  } catch {
    return []
  }
  return out
}
