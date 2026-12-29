import { createServiceClient } from '@/lib/supabase/server';
import type { HeroIndex, ThreadsaveRepository } from '@/lib/threadsave-sync';
import { heroVersion } from '@/lib/threadsave-library';

// Only the read-authorized MCP server adds these references to book results.
// Never mix a changed thumbnail with an earlier search or break ordinary reads.
export async function bookRefs(owner: string, acceptedAt: string, heroes: HeroIndex): Promise<Record<string, string>> {
  try {
    const { data, error } = await createServiceClient().rpc('threadsave_tbr_refs', {
      p_owner: owner, p_accepted_at: acceptedAt,
    });
    if (error || !data) return {};
    const sources = data as Record<string, { ref: string; version: string | null }>;
    return Object.fromEntries(Object.entries(sources)
      .filter(([code, s]) => s.version === (heroVersion(heroes, code) ?? null))
      .map(([code, s]) => [code, s.ref]));
  } catch { return {}; }
}

export async function heroPaired(keyHash: string): Promise<boolean> {
  const { data, error } = await createServiceClient().rpc('threadsave_hero_paired', { p_key_hash: keyHash });
  if (error) throw error;
  return data === true;
}

export async function putHero(keyHash: string, device: string, revision: number, code: string, sha256: string, jpeg: Buffer) {
  const { data, error } = await createServiceClient().rpc('threadsave_put_hero', {
    p_key_hash: keyHash, p_device: device, p_revision: revision,
    p_code: code, p_sha256: sha256, p_jpeg: jpeg.toString('base64'),
  });
  if (error) throw error;
  return data as { status: number; archive_code: string; revision: number; sha256: string; bytes: number; accepted_at: string };
}

export async function getHero(owner: string, version: string): Promise<Buffer | null> {
  const { data, error } = await createServiceClient().rpc('threadsave_get_hero', { p_owner: owner, p_version: version });
  if (error) throw error;
  return data ? Buffer.from(data, 'base64') : null;
}

async function heroIndex(owner: string, acceptedAt: string | null): Promise<HeroIndex | null> {
  // Keep text browsing available if the thumbnail service is down or a new
  // phone snapshot arrived between the two reads. Never infer an empty index.
  try {
    const { data, error } = await createServiceClient().rpc('threadsave_hero_index', { p_owner: owner, p_accepted_at: acceptedAt });
    return error ? null : data;
  } catch { return null; }
}

export const threadsaveRepository: ThreadsaveRepository = {
  async read(owner) {
    const { data, error } = await createServiceClient().from('threadsave_archive').select('payload,accepted_at').eq('id', 1).eq('owner_id', owner).maybeSingle();
    if (error) throw error;
    return data && { ...data, heroes: await heroIndex(owner, data.accepted_at) };
  },
  async publish(keyHash, payload, payloadHash) {
    const { data, error } = await createServiceClient().rpc('threadsave_publish', { p_key_hash: keyHash, p_snapshot: payload, p_payload_hash: payloadHash });
    if (error) throw error;
    return data;
  },
  async admin(owner, action, keyHash) {
    const { data, error } = await createServiceClient().rpc('threadsave_admin', { p_owner: owner, p_action: action, p_key_hash: keyHash });
    if (error) throw error;
    return data;
  },
};
