-- Pingu V1. Apply after lib/db/schema.sql (posts and tinker_entries).
-- No public policies. The browser never receives the service key or a token hash.
BEGIN;

CREATE TABLE IF NOT EXISTS public.pingu_mcp_clients (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL UNIQUE REFERENCES auth.users(id) ON DELETE CASCADE,
  secret_hash text NOT NULL CHECK (secret_hash ~ '^[0-9a-f]{64}$'),
  redirect_uri text NOT NULL CHECK (
    redirect_uri = 'https://chatgpt.com/connector_platform_oauth_redirect'
    OR redirect_uri ~ '^https://chatgpt\.com/connector/oauth/[A-Za-z0-9_-]{1,160}$'
  ),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- A grant starts as a short-lived, single-use code. On exchange the code is
-- cleared. Each refresh replaces both hashes in one conditional UPDATE.
CREATE TABLE IF NOT EXISTS public.pingu_mcp_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES public.pingu_mcp_clients(id) ON DELETE CASCADE,
  resource text NOT NULL,
  scope text NOT NULL CHECK (scope = 'pingu.proposals'),
  code_hash text UNIQUE,
  challenge text,
  access_hash text UNIQUE,
  refresh_hash text UNIQUE,
  access_until timestamptz,
  expires_at timestamptz NOT NULL,
  CHECK (
    (code_hash IS NOT NULL AND challenge IS NOT NULL AND access_hash IS NULL
      AND refresh_hash IS NULL AND access_until IS NULL) OR
    (code_hash IS NULL AND challenge IS NULL AND access_hash IS NOT NULL
      AND refresh_hash IS NOT NULL AND access_until IS NOT NULL)
  )
);
CREATE INDEX IF NOT EXISTS pingu_grants_client ON public.pingu_mcp_grants(client_id, expires_at);

CREATE TABLE IF NOT EXISTS public.content_proposals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  -- Historic attribution survives disconnection. A new client cannot query it.
  client_id uuid NOT NULL,
  request_key text NOT NULL CHECK (length(request_key) BETWEEN 1 AND 128),
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  kind text NOT NULL CHECK (kind IN ('blog','tinker')),
  draft jsonb NOT NULL CHECK (jsonb_typeof(draft) = 'object'),
  label text GENERATED ALWAYS AS (
    CASE WHEN kind = 'blog' THEN draft->>'title' ELSE draft->>'topic' END
  ) STORED NOT NULL,
  private_source text,
  private_note text,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','held','rejected','published')),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  received_at timestamptz NOT NULL DEFAULT now(),
  opened_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  published_slug text,
  UNIQUE (client_id, request_key),
  CHECK ((status = 'published') = (published_slug IS NOT NULL)),
  CHECK ((status IN ('rejected','published')) = (decided_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS proposals_inbox ON public.content_proposals(owner_id, status, received_at DESC, id);
CREATE INDEX IF NOT EXISTS proposals_by_client ON public.content_proposals(client_id, received_at DESC);

ALTER TABLE public.pingu_mcp_clients ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pingu_mcp_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.content_proposals ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.pingu_mcp_clients, public.pingu_mcp_grants, public.content_proposals
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, DELETE ON public.pingu_mcp_clients TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.pingu_mcp_grants TO service_role;
GRANT SELECT, UPDATE (opened_at) ON public.content_proposals TO service_role;

-- Resolve opaque access tokens to their live client and current admin, including
-- revocations and demotions. Supabase user JWTs are never proposal credentials.
CREATE OR REPLACE FUNCTION public.pingu_mcp_identity(p_hash text, p_resource text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object('owner_id', c.owner_id, 'client_id', c.id)
  FROM public.pingu_mcp_grants g
  JOIN public.pingu_mcp_clients c ON c.id = g.client_id
  JOIN auth.users u ON u.id = c.owner_id
  WHERE g.access_hash = p_hash AND g.resource = p_resource AND g.scope = 'pingu.proposals'
    AND g.access_until > now() AND g.expires_at > now()
    AND u.raw_app_meta_data->>'role' = 'admin'
$$;

CREATE OR REPLACE FUNCTION public.pingu_submit_proposal(
  p_owner uuid, p_client uuid, p_key text, p_fingerprint text, p_kind text,
  p_draft jsonb, p_source text, p_note text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  r public.content_proposals%ROWTYPE;
BEGIN
  -- Serialize retries and the per-client hourly write quota, including across
  -- concurrent serverless instances. A retry never replaces an editor's work.
  PERFORM 1 FROM public.pingu_mcp_clients WHERE id = p_client AND owner_id = p_owner FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','disconnected'); END IF;
  SELECT * INTO r FROM public.content_proposals
    WHERE client_id = p_client AND request_key = p_key AND owner_id = p_owner;
  IF FOUND THEN
    IF r.fingerprint IS DISTINCT FROM p_fingerprint THEN
      RETURN jsonb_build_object('error','request_conflict');
    END IF;
  ELSE
    IF (SELECT count(*) FROM public.content_proposals
        WHERE client_id = p_client AND received_at > now() - interval '1 hour') >= 30 THEN
      RETURN jsonb_build_object('error','rate_limited');
    END IF;
    INSERT INTO public.content_proposals
      (owner_id, client_id, request_key, fingerprint, kind, draft, private_source, private_note, status)
    VALUES (p_owner, p_client, p_key, p_fingerprint, p_kind, p_draft, p_source, p_note, 'pending')
    RETURNING * INTO r;
  END IF;
  RETURN jsonb_build_object('proposal_id',r.id,'kind',r.kind,'status',r.status,'received_at',r.received_at);
END $$;

-- Lock the reviewed revision and create the public row in the same transaction.
-- The private columns and original raw request are NEVER mixed into the payload.
CREATE OR REPLACE FUNCTION public.pingu_review_proposal(
  p_owner uuid, p_id uuid, p_revision integer, p_action text, p_edit jsonb,
  p_slug text, p_html text, p_excerpt text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  r public.content_proposals%ROWTYPE;
  next_status text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM auth.users WHERE id = p_owner AND raw_app_meta_data->>'role' = 'admin') THEN
    RETURN jsonb_build_object('error','forbidden');
  END IF;
  SELECT * INTO r FROM public.content_proposals WHERE id = p_id AND owner_id = p_owner FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','not_found'); END IF;
  IF r.revision IS DISTINCT FROM p_revision OR r.status IN ('published','rejected') THEN
    RETURN jsonb_build_object('error','stale');
  END IF;
  next_status := r.status;
  IF p_action = 'save' AND jsonb_typeof(p_edit) = 'object' THEN
    r.draft := p_edit;
  ELSIF p_action = 'hold' AND r.status = 'pending' THEN
    next_status := 'held';
  ELSIF p_action = 'resume' AND r.status = 'held' THEN
    next_status := 'pending';
  ELSIF p_action = 'reject' THEN
    next_status := 'rejected';
  ELSIF p_action = 'publish' AND r.status = 'pending' AND p_edit IS NULL
        AND p_slug ~ '^[a-z0-9-]{1,120}$' THEN
    IF r.kind = 'blog' AND length(btrim(p_html)) > 0 THEN
      INSERT INTO public.posts
        (slug, title, content_markdown, content_html, excerpt, category, tags, status, published_at, author_id)
      VALUES (
        p_slug, r.draft->>'title', r.draft->>'content_markdown', p_html, p_excerpt,
        NULLIF(r.draft->>'category',''),
        CASE WHEN jsonb_array_length(r.draft->'tags') > 0
          THEN ARRAY(SELECT jsonb_array_elements_text(r.draft->'tags')) ELSE NULL END,
        'published', now(), p_owner
      );
    ELSIF r.kind = 'tinker' THEN
      INSERT INTO public.tinker_entries (slug, topic, project, harness, prompt, source, status)
      VALUES (
        p_slug, r.draft->>'topic', NULLIF(r.draft->>'project',''), NULLIF(r.draft->>'harness',''),
        r.draft->>'prompt',
        CASE WHEN length(btrim(r.draft->>'public_source')) > 0
          THEN jsonb_build_object('note',r.draft->>'public_source') ELSE NULL END,
        'published'
      );
    ELSE
      RETURN jsonb_build_object('error','invalid');
    END IF;
    next_status := 'published';
    r.published_slug := p_slug;
  ELSE
    RETURN jsonb_build_object('error','invalid');
  END IF;
  UPDATE public.content_proposals SET draft = r.draft, status = next_status,
    opened_at = COALESCE(opened_at, now()), revision = revision + 1, updated_at = now(),
    decided_at = CASE WHEN next_status IN ('published','rejected') THEN now() END,
    published_slug = r.published_slug
    WHERE id = p_id;
  RETURN jsonb_build_object('status', next_status, 'slug', r.published_slug);
END $$;

REVOKE ALL ON FUNCTION public.pingu_mcp_identity(text,text),
  public.pingu_submit_proposal(uuid,uuid,text,text,text,jsonb,text,text),
  public.pingu_review_proposal(uuid,uuid,integer,text,jsonb,text,text,text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.pingu_mcp_identity(text,text),
  public.pingu_submit_proposal(uuid,uuid,text,text,text,jsonb,text,text),
  public.pingu_review_proposal(uuid,uuid,integer,text,jsonb,text,text,text)
  TO service_role;
COMMIT;
