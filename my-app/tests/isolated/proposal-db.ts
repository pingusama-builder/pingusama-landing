import { readFile } from "node:fs/promises"
import { PGlite } from "@electric-sql/pglite"

export const owner = "10000000-0000-4000-8000-000000000001"
export const other = "10000000-0000-4000-8000-000000000002"
export const sender = "20000000-0000-4000-8000-000000000001"

// PostgreSQL in memory only. Load the actual public table definitions and
// migration, without executing the unrelated Supabase Storage setup.
export async function proposalDb() {
  const db = new PGlite()
  const schema = await readFile(new URL("../../lib/db/schema.sql", import.meta.url), "utf8")
  const migration = await readFile(new URL("../../supabase/migrations/20261228_pingu_proposals.sql", import.meta.url), "utf8")
  await db.exec(
    "CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;" +
    "CREATE SCHEMA auth; CREATE TABLE auth.users(id uuid PRIMARY KEY, raw_app_meta_data jsonb);",
  )
  await db.query("INSERT INTO auth.users VALUES ($1, $3), ($2, $3)", [owner, other, JSON.stringify({ role: "admin" })])
  await db.exec(schema.slice(schema.indexOf("-- 2. Posts table"), schema.indexOf("-- 5. Storage bucket")))
  await db.exec(schema.slice(schema.indexOf("CREATE TABLE IF NOT EXISTS public.tinker_entries"), schema.indexOf("-- 12. 返景")))
  await db.exec(migration)
  await db.exec(migration)
  const sync = await readFile(new URL("../../supabase/migrations/20261018_threadsave_private_sync.sql", import.meta.url), "utf8")
  const reader = await readFile(new URL("../../supabase/migrations/20261228_threadsave_mcp.sql", import.meta.url), "utf8")
  // Pre-assign the sole archive owner before adding the second test admin.
  await db.query("UPDATE auth.users SET raw_app_meta_data = '{}' WHERE id = $1", [other])
  await db.exec(sync)
  await db.query("UPDATE auth.users SET raw_app_meta_data = $2 WHERE id = $1", [other, JSON.stringify({ role: "admin" })])
  await db.exec(reader)
  await db.exec(reader)
  const heroes = await readFile(new URL("../../supabase/migrations/20261229_threadsave_heroes.sql", import.meta.url), "utf8")
  await db.exec(heroes)
  await db.exec(heroes)
  await db.exec(schema.slice(schema.indexOf("-- 7. Bench config"), schema.indexOf("-- 9.")))
  const tbr = await readFile(new URL("../../supabase/migrations/20261229_tbr_proposals.sql", import.meta.url), "utf8")
  await db.exec(tbr)
  await db.exec(tbr)
  return db
}
