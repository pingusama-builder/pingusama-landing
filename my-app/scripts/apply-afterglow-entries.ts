// Apply the public.afterglow_entries migration (返景 trove) + private bucket
// `afterglow-files` to prod Supabase via the Management API. Reads
// SUPABASE_ACCESS_TOKEN from .env.local (never prints it). Idempotent.
//
// ⚠️  DO NOT RUN against prod until the branch has passed review and Robin
// has given explicit go-ahead (HANDOFF.md §4 G1).
// Run: npx tsx scripts/apply-afterglow-entries.ts
import * as fs from "node:fs";
import * as path from "node:path";

const envFile = fs.readFileSync(path.join(process.cwd(), ".env.local"), "utf8");
const env: Record<string, string> = {};
for (const line of envFile.split("\n")) {
  const m = line.match(/^([A-Z_]+)=(.*)$/);
  if (m) env[m[1]] = m[2].replace(/^"|"$/g, "");
}

const token = env.SUPABASE_ACCESS_TOKEN;
const supaUrl = env.NEXT_PUBLIC_SUPABASE_URL!;
const ref = supaUrl.replace(/^https:\/\//, "").split(".")[0];

if (!token) {
  console.error("SUPABASE_ACCESS_TOKEN not found in .env.local");
  process.exit(1);
}
console.log(`project ref: ${ref}`);
console.log(`token present: len ${token.length} (prefix ${token.slice(0, 4)}…)`);

const API = `https://api.supabase.com/v1/projects/${ref}/database/query`;

async function runSql(query: string, label: string) {
  const res = await fetch(API, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query }),
  });
  const text = await res.text();
  let body: any = text;
  try { body = text ? JSON.parse(text) : null; } catch {}
  console.log(`[${label}] HTTP ${res.status}`);
  if (!res.ok) {
    console.log(`  response: ${typeof body === "string" ? body.slice(0, 500) : JSON.stringify(body).slice(0, 500)}`);
  } else {
    console.log(`  ok${body ? " · " + (typeof body === "string" ? body.slice(0, 200) : JSON.stringify(body).slice(0, 200)) : ""}`);
  }
  return res.ok;
}

async function main() {
  const ok = await runSql("SELECT 1 AS probe;", "connectivity SELECT 1");
  if (!ok) {
    console.error("connectivity failed — check token / endpoint. Aborting.");
    process.exit(1);
  }

  await runSql(
    `CREATE TABLE IF NOT EXISTS public.afterglow_entries (
       id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
       slug text UNIQUE NOT NULL,
       title text NOT NULL,
       kind text NOT NULL CHECK (kind IN ('code', 'proposal', 'file', 'note')),
       summary text NOT NULL,
       hold_type text NOT NULL CHECK (hold_type IN ('blocked', 'steeping', 'settled')),
       hold_reason text,
       CONSTRAINT afterglow_hold_reason_required
         CHECK (hold_type = 'settled' OR (hold_reason IS NOT NULL AND char_length(btrim(hold_reason)) > 0)),
       project_slug text NOT NULL,
       project_name text NOT NULL,
       project_remote text,
       git_version text NOT NULL,
       git_commit text,
       git_branch text,
       git_dirty boolean NOT NULL DEFAULT false,
       crystallised_at timestamptz NOT NULL,
       harness text,
       prompt_ref text,
       tags text[] NOT NULL DEFAULT '{}',
       body_markdown text NOT NULL DEFAULT '',
       body_html text NOT NULL DEFAULT '',
       attachments jsonb NOT NULL DEFAULT '[]'::jsonb,
       cover_name text,
       cover_poster_name text,
       status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'published', 'archived')),
       sort_order integer NOT NULL DEFAULT 0,
       dedupe_key text NOT NULL,
       created_at timestamptz NOT NULL DEFAULT now(),
       updated_at timestamptz NOT NULL DEFAULT now()
     );`,
    "create afterglow_entries",
  );
  await runSql(
    `CREATE INDEX IF NOT EXISTS idx_afterglow_published_order
       ON public.afterglow_entries (status, sort_order ASC, crystallised_at DESC);`,
    "create published order index",
  );
  await runSql(
    `CREATE INDEX IF NOT EXISTS idx_afterglow_hold_type
       ON public.afterglow_entries (hold_type) WHERE status = 'published';`,
    "create hold_type index",
  );
  await runSql(
    `CREATE INDEX IF NOT EXISTS idx_afterglow_dedupe
       ON public.afterglow_entries (dedupe_key);`,
    "create dedupe index",
  );
  await runSql(
    "ALTER TABLE public.afterglow_entries ENABLE ROW LEVEL SECURITY;",
    "enable RLS on afterglow_entries",
  );
  // Zero anon/authenticated policies on purpose (service-role reads only).
  await runSql(
    `CREATE TABLE IF NOT EXISTS public.afterglow_write_events (
       id bigserial PRIMARY KEY,
       kind text NOT NULL,
       created_at timestamptz NOT NULL DEFAULT now()
     );
     CREATE INDEX IF NOT EXISTS idx_afterglow_write_events_created
       ON public.afterglow_write_events (created_at DESC);
     ALTER TABLE public.afterglow_write_events ENABLE ROW LEVEL SECURITY;`,
    "create afterglow_write_events + RLS",
  );
  await runSql(
    `CREATE TABLE IF NOT EXISTS public.afterglow_ingest_keys (
       id integer PRIMARY KEY CHECK (id = 1),
       key_hash text,
       rotated_at timestamptz,
       updated_at timestamptz NOT NULL DEFAULT now()
     );
     ALTER TABLE public.afterglow_ingest_keys ENABLE ROW LEVEL SECURITY;`,
    "create afterglow_ingest_keys + RLS",
  );
  await runSql(
    `INSERT INTO storage.buckets (id, name, public, file_size_limit)
     VALUES ('afterglow-files', 'afterglow-files', false, 5242880)
     ON CONFLICT (id) DO UPDATE SET public = false, file_size_limit = 5242880;`,
    "create private bucket afterglow-files",
  );

  await runSql(
    `SELECT c.relrowsecurity AS rls_on,
            (SELECT count(*) FROM pg_indexes WHERE schemaname='public' AND tablename='afterglow_entries') AS idx_count,
            (SELECT count(*) FROM pg_policies WHERE schemaname='public' AND tablename='afterglow_entries') AS policy_count,
            (SELECT public FROM storage.buckets WHERE id='afterglow-files') AS bucket_public,
            (SELECT file_size_limit FROM storage.buckets WHERE id='afterglow-files') AS bucket_file_size_limit,
            (SELECT relrowsecurity FROM pg_class WHERE relname='afterglow_ingest_keys') AS ingest_keys_rls
       FROM pg_class c WHERE c.relname='afterglow_entries';`,
    "verify state",
  );
}

main().catch(e => { console.error("fatal:", e); process.exit(1); });
