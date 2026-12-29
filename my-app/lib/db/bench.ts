import { createServiceClient } from "@/lib/supabase/server";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ShelfData, VaultData } from "@/lib/books";

const SHELF_PATH = join(process.cwd(), "lib", "data", "shelf.json");
const VAULT_PATH = join(process.cwd(), "lib", "data", "vault.json");

export async function loadShelf(): Promise<ShelfData> {
  return loadFromSupabase<ShelfData>("shelf", SHELF_PATH);
}

export async function loadVault(): Promise<VaultData> {
  return loadFromSupabase<VaultData>("vault", VAULT_PATH);
}

export async function saveShelf(shelf: ShelfData): Promise<void> {
  // A long-running cover lookup or an editor left open across a TBR approval
  // must not replace the new books with its old snapshot.
  const client = createServiceClient();
  const change = { key: "shelf", data: shelf, updated_at: new Date().toISOString() };
  const update = client.from("bench").update(change).eq("key", "shelf");
  const guarded = shelf.tbrGeneration
    ? update.eq("data->>tbrGeneration", shelf.tbrGeneration)
    : update.is("data->>tbrGeneration", null);
  const { data, error } = await guarded.select("key").maybeSingle();
  if (error) throw new Error("未能儲存書架，請稍後再試。");
  if (data) return;
  if (!shelf.tbrGeneration) {
    // Preserve first-time setup without overwriting an existing shelf.
    const created = await client.from("bench")
      .upsert(change, { onConflict: "key", ignoreDuplicates: true }).select("key").maybeSingle();
    if (created.error) throw new Error("未能建立書架，請稍後再試。");
    if (created.data) return;
  }
  throw new Error("待批箱已加入新書。請先保留未儲存嘅修改，重新載入書架再試。");
}

export async function readShelfSnapshot(): Promise<{ shelf: ShelfData; updatedAt: string | null }> {
  const { data, error } = await createServiceClient()
    .from("bench").select("data, updated_at").eq("key", "shelf").single();
  if (error || !data) throw new Error("Unable to read the saved shelf");
  return { shelf: data.data as ShelfData, updatedAt: data.updated_at as string | null };
}

export async function saveShelfIfUnchanged(shelf: ShelfData, updatedAt: string | null): Promise<boolean> {
  const previousTime = updatedAt === null ? 0 : Date.parse(updatedAt);
  if (!Number.isFinite(previousTime)) throw new Error("Invalid shelf timestamp");
  const query = createServiceClient().from("bench")
    .update({ data: shelf, updated_at: new Date(Math.max(Date.now(), previousTime + 1)).toISOString() }).eq("key", "shelf");
  const match = updatedAt === null ? query.is("updated_at", null) : query.eq("updated_at", updatedAt);
  const { data, error } = await match.select("key").maybeSingle();
  if (error) throw new Error("Unable to save the shelf");
  return data !== null;
}

export async function saveVault(vault: VaultData): Promise<void> {
  await saveToSupabase("vault", vault);
}

async function loadFromSupabase<T>(key: string, fallbackPath: string): Promise<T> {
  try {
    const client = createServiceClient();
    const { data, error } = await client
      .from("bench")
      .select("data")
      .eq("key", key)
      .single();
    if (error || !data) {
      throw new Error(error?.message ?? `No bench row for ${key}`);
    }
    return data.data as T;
  } catch (err) {
    console.warn(
      `Supabase bench load failed for ${key}, falling back to JSON:`,
      err instanceof Error ? err.message : err
    );
    const raw = readFileSync(fallbackPath, "utf8");
    return JSON.parse(raw) as T;
  }
}

async function saveToSupabase(key: string, data: unknown): Promise<void> {
  const client = createServiceClient();
  const { error } = await client.from("bench").upsert(
    {
      key,
      data,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "key" }
  );
  if (error) {
    throw new Error(`Failed to save ${key} to Supabase: ${error.message}`);
  }
}
