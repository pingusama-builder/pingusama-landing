-- Idempotent Supabase blog backend schema

-- 1. Enable pgcrypto so gen_random_uuid() is available
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;

-- 2. Posts table
CREATE TABLE IF NOT EXISTS public.posts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text UNIQUE NOT NULL,
  title text NOT NULL,
  excerpt text,
  content_markdown text NOT NULL,
  content_html text NOT NULL,
  category text,
  tags text[],
  status text NOT NULL DEFAULT 'draft',
  published_at timestamptz,
  updated_at timestamptz DEFAULT now(),
  created_at timestamptz DEFAULT now(),
  author_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  cover_image_url text,
  meta_description text,
  search_vector tsvector
    GENERATED ALWAYS AS (
      setweight(to_tsvector('english', coalesce(title, '')), 'A') ||
      setweight(to_tsvector('english', coalesce(excerpt, '')), 'B') ||
      setweight(to_tsvector('english', coalesce(content_markdown, '')), 'C')
    ) STORED
);

-- 3. Indexes
CREATE INDEX IF NOT EXISTS idx_posts_search_vector ON public.posts USING GIN (search_vector);
CREATE INDEX IF NOT EXISTS idx_posts_status_published_at ON public.posts (status, published_at DESC NULLS LAST);
CREATE INDEX IF NOT EXISTS idx_posts_category ON public.posts (category);
CREATE INDEX IF NOT EXISTS idx_posts_tags ON public.posts USING GIN (tags);

-- 3b. Row-Level Security on posts
-- The app reads/writes posts ONLY through the service-role key (lib/db/posts.ts),
-- which bypasses RLS. Anon/authenticated clients never touch this table directly,
-- so we lock it down: public can read published posts, nobody (anon/auth) can write.
-- All writes happen via the service role, which is unaffected.
ALTER TABLE public.posts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Public read published posts" ON public.posts;
CREATE POLICY "Public read published posts"
  ON public.posts
  FOR SELECT
  TO anon, authenticated
  USING (status = 'published');

-- No INSERT/UPDATE/DELETE policies for anon/authenticated: writes are
-- service-role only. This is what closes the "publicly accessible table" hole.

-- 4. Search function
CREATE OR REPLACE FUNCTION public.search_posts(query_text text)
RETURNS SETOF public.posts
LANGUAGE sql
STABLE
-- Pin the search_path so an attacker can't shadow an unqualified name via a
-- mutable role search_path (Supabase linter: function_search_path_mutable).
-- public.posts is schema-qualified below; builtins resolve via pg_catalog
-- (always implicitly first). `extensions` is included per Supabase convention.
SET search_path = public, extensions
AS $$
  SELECT *
  FROM public.posts
  WHERE status = 'published'
    AND search_vector @@ plainto_tsquery('english', query_text)
  ORDER BY ts_rank_cd(search_vector, plainto_tsquery('english', query_text)) DESC;
$$;

-- 5. Storage bucket for blog assets
INSERT INTO storage.buckets (id, name, public)
VALUES ('blog-assets', 'blog-assets', true)
ON CONFLICT (id) DO NOTHING;

-- 6. Storage policies (idempotent)
DO $$
BEGIN
  -- NOTE: no FOR SELECT policy. The bucket is `public = true`, so object reads
  -- via the public URL (https://.../storage/v1/object/public/blog-assets/…)
  -- are authorized by the bucket's public flag — they do NOT need an RLS SELECT
  -- policy. A broad SELECT policy would only enable the Storage `list` API,
  -- letting anyone enumerate every object key in the bucket (Supabase linter:
  -- public_bucket_allows_listing). The app reads images via <img src> on public
  -- URLs and never calls `.list()`, so no SELECT policy is needed.

  -- Authenticated upload
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'storage'
      AND tablename  = 'objects'
      AND policyname = 'Authenticated upload for blog-assets'
  ) THEN
    CREATE POLICY "Authenticated upload for blog-assets"
      ON storage.objects
      FOR INSERT
      TO authenticated
      WITH CHECK (bucket_id = 'blog-assets');
  END IF;

  -- Authenticated update
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'storage'
      AND tablename  = 'objects'
      AND policyname = 'Authenticated update for blog-assets'
  ) THEN
    CREATE POLICY "Authenticated update for blog-assets"
      ON storage.objects
      FOR UPDATE
      TO authenticated
      USING (bucket_id = 'blog-assets')
      WITH CHECK (bucket_id = 'blog-assets');
  END IF;

  -- Authenticated delete
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'storage'
      AND tablename  = 'objects'
      AND policyname = 'Authenticated delete for blog-assets'
  ) THEN
    CREATE POLICY "Authenticated delete for blog-assets"
      ON storage.objects
      FOR DELETE
      TO authenticated
      USING (bucket_id = 'blog-assets');
  END IF;
END $$;

-- 7. Bench config (shelf + vault as JSON). Service-role only; no public RLS policies.
CREATE TABLE IF NOT EXISTS public.bench (
  key text PRIMARY KEY,
  data jsonb NOT NULL,
  updated_at timestamptz DEFAULT now()
);

ALTER TABLE public.bench ENABLE ROW LEVEL SECURITY;

-- 8. Book metadata + mirrored cover pointers. Service-role only (like bench).
CREATE TABLE IF NOT EXISTS public.books (
  isbn13           text PRIMARY KEY,
  google_books_id  text,
  title            text NOT NULL,
  subtitle         text,
  authors          text[] NOT NULL DEFAULT '{}',
  publisher        text,
  published_date   text,
  page_count       int,
  info_link        text,
  isbn10           text,
  cover_url        text,
  cover_source     text,
  has_cover        boolean NOT NULL DEFAULT false,
  last_fetched_at  timestamptz,
  updated_at       timestamptz DEFAULT now()
);

ALTER TABLE public.books ENABLE ROW LEVEL SECURITY;

-- 9. Storage bucket for mirrored book covers. Public read (browser <img>),
-- authenticated writes (admin warming path).
INSERT INTO storage.buckets (id, name, public)
VALUES ('covers', 'covers', true)
ON CONFLICT (id) DO NOTHING;

DO $$
BEGIN
  -- NOTE: no FOR SELECT policy — same rationale as blog-assets above. The
  -- bucket is `public = true`, so public <img> reads work without an RLS
  -- SELECT policy; a SELECT policy would only enable object enumeration via
  -- the Storage `list` API (Supabase linter: public_bucket_allows_listing).
  -- Admin warming uploads via the service-role client bypass RLS anyway.

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'storage'
      AND tablename  = 'objects'
      AND policyname = 'Authenticated upload for covers'
  ) THEN
    CREATE POLICY "Authenticated upload for covers"
      ON storage.objects
      FOR INSERT
      TO authenticated
      WITH CHECK (bucket_id = 'covers');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'storage'
      AND tablename  = 'objects'
      AND policyname = 'Authenticated update for covers'
  ) THEN
    CREATE POLICY "Authenticated update for covers"
      ON storage.objects
      FOR UPDATE
      TO authenticated
      USING (bucket_id = 'covers')
      WITH CHECK (bucket_id = 'covers');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'storage'
      AND tablename  = 'objects'
      AND policyname = 'Authenticated delete for covers'
  ) THEN
    CREATE POLICY "Authenticated delete for covers"
      ON storage.objects
      FOR DELETE
      TO authenticated
      USING (bucket_id = 'covers');
  END IF;
END $$;

-- =====================================================
-- 10. Site-aware chatbot — memory + conversation store
-- Service-role only (like bench/books); the bot reads/writes these
-- server-side. NO public RLS policies. The bot's tool surface is
-- strictly scoped to these tables; it can never touch posts/books/
-- bench/storage (those write functions are never imported in the
-- chat code path), so prompt injection cannot mutate the public site.
-- =====================================================

-- Conversation threads (resumable, reviewable; admin-only audience).
CREATE TABLE IF NOT EXISTS public.chat_threads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL DEFAULT 'New conversation',
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now()
);

ALTER TABLE public.chat_threads ENABLE ROW LEVEL SECURITY;

-- Messages within a thread (role: user | assistant | tool).
CREATE TABLE IF NOT EXISTS public.chat_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  thread_id uuid NOT NULL REFERENCES public.chat_threads(id) ON DELETE CASCADE,
  role text NOT NULL,
  content text,
  tool_calls jsonb,
  created_at timestamptz DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_chat_messages_thread ON public.chat_messages (thread_id, created_at);

ALTER TABLE public.chat_messages ENABLE ROW LEVEL SECURITY;

-- Model visibility + control (companion feature 3/3) — additive.
ALTER TABLE public.chat_threads ADD COLUMN IF NOT EXISTS model_preference text;
ALTER TABLE public.chat_threads ADD COLUMN IF NOT EXISTS one_turn_override text;
ALTER TABLE public.chat_messages ADD COLUMN IF NOT EXISTS model text;
ALTER TABLE public.chat_messages ADD COLUMN IF NOT EXISTS reasoning text;
ALTER TABLE public.chat_messages ADD COLUMN IF NOT EXISTS telemetry jsonb;
-- web_research: per-assistant-call audit of the public-web evidence available
-- to the model when it produced this assistant message (advisor round 2 Q1).
-- Additive/nullable. Read-only debug material — NOT chat content, NOT durable
-- memory, NOT input to save_memory or history reconstruction. Invisible to
-- rowToMistral (which maps only role/content/tool_calls), so it cannot feed
-- stale web evidence back into next turn's history.
ALTER TABLE public.chat_messages ADD COLUMN IF NOT EXISTS web_research jsonb;

-- Auto memory inference (companion feature 1/3) — additive.
ALTER TABLE public.chat_threads ADD COLUMN IF NOT EXISTS last_inferred_at timestamptz NULL;
ALTER TABLE public.chat_memories ADD COLUMN IF NOT EXISTS source text NULL DEFAULT 'chat';

-- Memory bank — the bot's own durable, self-refining scratchpad.
-- Mirrors Claude Code's memory system: one record per durable fact,
-- types (user/feedback/project/reference/idea), plus a `site` type for
-- auto-maintained per-category awareness (site:blog, site:shelf, ...).
-- `embedding` is intentionally NOT added yet (deferred to a future pgvector
-- migration) so the pilot deploys without requiring the vector extension;
-- recallMemories() loads all active rows now and swaps to filtered/semantic
-- later without changing callers.
CREATE TABLE IF NOT EXISTS public.chat_memories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  type text NOT NULL CHECK (type IN ('user','feedback','project','reference','idea','site')),
  name text NOT NULL,
  description text NOT NULL,
  content text NOT NULL,
  links text[] NOT NULL DEFAULT '{}',
  source_thread_id uuid REFERENCES public.chat_threads(id) ON DELETE SET NULL,
  fingerprint text,
  last_used_at timestamptz DEFAULT now(),
  last_synced_at timestamptz,
  created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now(),
  active boolean NOT NULL DEFAULT true
);

-- Unique among active memories (soft-deleted rows don't collide).
CREATE UNIQUE INDEX IF NOT EXISTS uniq_chat_memories_active_name
  ON public.chat_memories (name) WHERE active = true;

-- Fast recall: active rows, most-recently-used first.
CREATE INDEX IF NOT EXISTS idx_chat_memories_active_used
  ON public.chat_memories (active, last_used_at DESC);

CREATE INDEX IF NOT EXISTS idx_chat_memories_type
  ON public.chat_memories (type) WHERE active = true;

ALTER TABLE public.chat_memories ENABLE ROW LEVEL SECURITY;

-- No INSERT/UPDATE/DELETE/SELECT policies for anon/authenticated:
-- all access is service-role only (lib/db/chat.ts), which bypasses RLS.
-- This is what keeps the memory bank (and thus the bot) off the public surface.

-- 10b. Blog writing companion (companion feature 2/3) — additive, discriminated threads.
-- Add the discriminator column (its DEFAULT 'chat' backfills existing rows in
-- Postgres), sweep any remaining NULLs, then tighten. Order matters: the UPDATE
-- must run AFTER the column exists, so ADD COLUMN comes first.
ALTER TABLE public.chat_threads ADD COLUMN IF NOT EXISTS purpose text NULL DEFAULT 'chat';
UPDATE chat_threads SET purpose = 'chat' WHERE purpose IS NULL;
ALTER TABLE public.chat_threads ADD COLUMN IF NOT EXISTS subject_type text NULL;
ALTER TABLE public.chat_threads ADD COLUMN IF NOT EXISTS subject_key text NULL;
ALTER TABLE public.chat_threads ALTER COLUMN purpose SET DEFAULT 'chat';
ALTER TABLE public.chat_threads ALTER COLUMN purpose SET NOT NULL;
DO $$ BEGIN
  ALTER TABLE public.chat_threads ADD CONSTRAINT chat_threads_purpose_check
    CHECK (purpose IN ('chat', 'blog-companion'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS uniq_companion_thread_subject
  ON public.chat_threads (subject_type, subject_key)
  WHERE purpose = 'blog-companion' AND subject_key IS NOT NULL;

-- 10c. Pending source-choice store (external-verification suggestion, round-7
-- pivot) — additive. When the detector PROPOSES external verification on an
-- auto turn, the turn PAUSES before synthesis and a pending choice row is
-- written here. The user's approve/decline is a second POST (a resume) that
-- resolves the row: approve → existing audited web pipeline; decline →
-- site-first synthesis. Turn-scoped + consumed-on-resume — NOT a durable
-- preference, NOT memory, NOT chat content.
--
-- Why a SEPARATE table (not a chat_messages row): rowToMistral rebuilds
-- Mistral history from chat_messages; a suggestion stored as an assistant
-- chat_messages row would be re-fed to the model next turn as a real
-- assistant answer. Keeping it in its own table structurally guarantees the
-- suggestion never enters Mistral's context (no fragile rowToMistral skip).
-- The suggestion is a UI artifact, not a real assistant message.
--
-- Service-role only (like chat_messages/chat_memories); NO public RLS
-- policies. Never read by saveMemory/recallMemories/durable context; never
-- written to chat_memories. A background sweep can delete resolved rows
-- (resolved_at IS NOT NULL).
CREATE TABLE IF NOT EXISTS public.pending_source_choices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  thread_id uuid NOT NULL REFERENCES public.chat_threads(id) ON DELETE CASCADE,
  user_message_id uuid NOT NULL REFERENCES public.chat_messages(id) ON DELETE CASCADE,
  reason text NOT NULL,
  subject text,
  message_text text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  choice text
);

-- One unresolved pending choice per thread at a time (the active turn).
CREATE UNIQUE INDEX IF NOT EXISTS uniq_pending_source_choices_unresolved
  ON public.pending_source_choices (thread_id) WHERE resolved_at IS NULL;

ALTER TABLE public.pending_source_choices ENABLE ROW LEVEL SECURITY;

-- =====================================================
-- 11. 燈工房 (tinker) — 靈氣 prompts trove. Mirrors posts:
-- service-role writes (lib/db/tinker.ts), public reads published only.
-- Source files (transcripts etc.) upload to the blog-assets bucket under a
-- `tinker/` prefix (reuse bucket + auth policies, no new bucket); the public
-- URL is stored in the `source` jsonb. Service-role only writes, like posts.
-- =====================================================
CREATE TABLE IF NOT EXISTS public.tinker_entries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text UNIQUE NOT NULL,
  topic text NOT NULL,
  project text,
  harness text,
  prompt text NOT NULL,
  source jsonb,
  status text NOT NULL DEFAULT 'published',
  sort_order int NOT NULL DEFAULT 0,
  updated_at timestamptz DEFAULT now(),
  created_at timestamptz DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_tinker_entries_status_sort
  ON public.tinker_entries (status, sort_order, created_at DESC);

ALTER TABLE public.tinker_entries ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Public read published tinker entries" ON public.tinker_entries;
CREATE POLICY "Public read published tinker entries"
  ON public.tinker_entries
  FOR SELECT
  TO anon, authenticated
  USING (status = 'published');

-- No INSERT/UPDATE/DELETE policies for anon/authenticated: writes are
-- service-role only (same closure as posts).

-- =====================================================
-- 12. 返景 (afterglow) — 燈工房的孿生房. External project crystals
-- ingested by the pingu-afterglow skill (status='pending' review sandbox),
-- published by admin, read publicly via /api/afterglow-entries.
--
-- SECURITY (supabase-schema-security-lint):
--   - RLS ENABLED with ZERO anon/authenticated policies: every read/write
--     goes through createServiceClient(). Direct PostgREST scraping of
--     body_markdown / dedupe_key by anon key holders is impossible.
--   - Attachment bytes live in a PRIVATE bucket `afterglow-files`
--     (public=false) with zero broad SELECT policies on storage.objects;
--     downloads are 302 redirects to short-lived signed URLs.
--   - External ingest is always forced to status='pending' (server-side).
-- =====================================================
CREATE TABLE IF NOT EXISTS public.afterglow_entries (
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
  cover_name text,               -- display-face image: one of the stored image attachments
  cover_poster_name text,        -- optional still poster for animated covers (prefers-reduced-motion)
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'published', 'archived')),
  sort_order integer NOT NULL DEFAULT 0,
  dedupe_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_afterglow_published_order
  ON public.afterglow_entries (status, sort_order ASC, crystallised_at DESC);

CREATE INDEX IF NOT EXISTS idx_afterglow_hold_type
  ON public.afterglow_entries (hold_type) WHERE status = 'published';

CREATE INDEX IF NOT EXISTS idx_afterglow_dedupe
  ON public.afterglow_entries (dedupe_key);

ALTER TABLE public.afterglow_entries ENABLE ROW LEVEL SECURITY;
-- Zero anon/authenticated policies on purpose (per supabase-schema-security-lint):
-- all reads go through createServiceClient() in /api/afterglow-entries which
-- filters status='published' AND strips body_markdown / dedupe_key via toPublicShape().

-- Lightweight rate-limit log for the external ingest routes (30 writes/hour,
-- no Redis/KV dependency). Service-role only; RLS enabled, zero policies.
CREATE TABLE IF NOT EXISTS public.afterglow_write_events (
  id bigserial PRIMARY KEY,
  kind text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_afterglow_write_events_created
  ON public.afterglow_write_events (created_at DESC);

ALTER TABLE public.afterglow_write_events ENABLE ROW LEVEL SECURITY;

-- Single active external-ingest key for the pingu-afterglow skill (mirrors
-- Threadsave's pairing flow): the admin generates/rotates/revokes a random
-- 32-byte token from /admin/afterglow; ONLY its sha256 hex hash is stored
-- here (never the plaintext). Service-role only; RLS on, zero policies.
-- key_hash IS NULL means revoked / never generated → ingest fails closed.
CREATE TABLE IF NOT EXISTS public.afterglow_ingest_keys (
  id integer PRIMARY KEY CHECK (id = 1),
  key_hash text,
  rotated_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.afterglow_ingest_keys ENABLE ROW LEVEL SECURITY;

-- Private attachment bucket (zero broad SELECT policies on storage.objects).
INSERT INTO storage.buckets (id, name, public, file_size_limit)
VALUES ('afterglow-files', 'afterglow-files', false, 5242880)
ON CONFLICT (id) DO UPDATE SET public = false, file_size_limit = 5242880;

-- The private Dot inbox, OAuth grants and publication RPCs live in the
-- idempotent supabase/migrations/20261228_pingu_proposals.sql. Apply it
-- after this base schema, as with the other standalone app migrations.
