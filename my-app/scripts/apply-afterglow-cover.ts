// Apply the 返景 (afterglow) display-face (cover) migration to prod Supabase:
//   - add `cover_name` + `cover_poster_name` columns to public.afterglow_entries
//   - backfill the first published entry's cover to its existing 07-full.png
//     screenshot (idempotent; only when cover_name is still NULL)
//   - re-upload that cover object with `image/png` Content-Type so <img> can
//     display it inline (the original skill upload used octet-stream; old
//     objects are not touched unless they are the backfilled cover)
// Reads SUPABASE_ACCESS_TOKEN / SUPABASE_SERVICE_ROLE_KEY from .env.local
// (never prints them). Idempotent — safe to re-run.
//
// Run: npx tsx scripts/apply-afterglow-cover.ts
import * as fs from "node:fs";
import * as path from "node:path";
import { createClient } from "@supabase/supabase-js";

const envFile = fs.readFileSync(path.join(process.cwd(), ".env.local"), "utf8");
const env: Record<string, string> = {};
for (const line of envFile.split("\n")) {
  const m = line.match(/^([A-Z_]+)=(.*)$/);
  if (m) env[m[1]] = m[2].replace(/^"|"$/g, "");
}

const token = env.SUPABASE_ACCESS_TOKEN;
const supaUrl = env.NEXT_PUBLIC_SUPABASE_URL;
const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
const ref = (supaUrl || "").replace(/^https:\/\//, "").split(".")[0];

if (!token) {
  console.error("SUPABASE_ACCESS_TOKEN not found in .env.local");
  process.exit(1);
}
if (!supaUrl || !serviceKey) {
  console.error("NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not found in .env.local");
  process.exit(1);
}
console.log(`project ref: ${ref}`);
console.log(`token present: len ${token.length} (prefix ${token.slice(0, 4)}…)`);

const API = `https://api.supabase.com/v1/projects/${ref}/database/query`;

async function runSql(query: string, label: string): Promise<unknown> {
  const res = await fetch(API, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query }),
  });
  const text = await res.text();
  let body: unknown = text;
  try { body = text ? JSON.parse(text) : null; } catch {}
  console.log(`[${label}] HTTP ${res.status}`);
  if (!res.ok) {
    console.log(`  response: ${typeof body === "string" ? body.slice(0, 500) : JSON.stringify(body).slice(0, 500)}`);
  } else {
    console.log(`  ok${body ? " · " + (typeof body === "string" ? body.slice(0, 300) : JSON.stringify(body).slice(0, 300)) : ""}`);
  }
  if (!res.ok) throw new Error(`SQL step failed: ${label}`);
  return body;
}

const BACKFILL_SLUG = "cultist-simulator-prototype";
const BACKFILL_COVER = "07-full.png";

async function main() {
  const ok = await runSql("SELECT 1 AS probe;", "connectivity SELECT 1");
  void ok;

  // 1. additive schema change (idempotent)
  await runSql(
    `ALTER TABLE public.afterglow_entries
       ADD COLUMN IF NOT EXISTS cover_name text,
       ADD COLUMN IF NOT EXISTS cover_poster_name text;`,
    "add cover_name + cover_poster_name",
  );

  // 2. verify the columns exist
  await runSql(
    `SELECT column_name, data_type
       FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'afterglow_entries'
        AND column_name IN ('cover_name', 'cover_poster_name')
      ORDER BY column_name;`,
    "verify columns",
  );

  // 3. backfill the first entry's cover to its existing screenshot (only if still NULL)
  await runSql(
    `UPDATE public.afterglow_entries
        SET cover_name = '${BACKFILL_COVER}',
            updated_at = now()
      WHERE slug = '${BACKFILL_SLUG}'
        AND cover_name IS NULL
        AND attachments @> '[{"name":"${BACKFILL_COVER}","kind":"stored"}]'::jsonb;`,
    "backfill first entry cover",
  );

  // 4. verify the row
  await runSql(
    `SELECT slug, cover_name, cover_poster_name
       FROM public.afterglow_entries
      WHERE slug = '${BACKFILL_SLUG}';`,
    "verify backfilled row",
  );

  // 5. re-upload the cover object with the right Content-Type (image/png) so
  //    <img> renders inline. Supabase stores the Content-Type set at upload
  //    time; the original skill upload used application/octet-stream.
  const supabase = createClient(supaUrl, serviceKey, { auth: { persistSession: false } });
  const { data: row, error: rowErr } = await supabase
    .from("afterglow_entries")
    .select("attachments")
    .eq("slug", BACKFILL_SLUG)
    .maybeSingle();
  if (rowErr || !row) {
    console.log(`[mime fix] skipped — could not read row: ${rowErr?.message ?? "missing"}`);
    return;
  }
  const attachments = (row as { attachments?: Array<{ name: string; kind: string; sha256: string }> }).attachments ?? [];
  const att = attachments.find((a) => a.name === BACKFILL_COVER && a.kind === "stored");
  if (!att || !att.sha256) {
    console.log("[mime fix] skipped — cover attachment not found");
    return;
  }
  const objectPath = `by-hash/${att.sha256.toLowerCase()}/${BACKFILL_COVER}`;
  const { data: blob, error: dlErr } = await supabase.storage
    .from("afterglow-files")
    .download(objectPath);
  if (dlErr || !blob) {
    console.log(`[mime fix] skipped — download failed: ${dlErr?.message ?? "no data"}`);
    return;
  }
  const bytes = Buffer.from(await blob.arrayBuffer());
  const { error: upErr } = await supabase.storage
    .from("afterglow-files")
    .upload(objectPath, bytes, { contentType: "image/png", upsert: true });
  if (upErr) {
    console.log(`[mime fix] failed: ${upErr.message}`);
    process.exitCode = 1;
  } else {
    console.log(`[mime fix] re-uploaded ${objectPath} with image/png (${bytes.length} bytes)`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
