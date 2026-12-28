-- Apply after 20261018_threadsave_private_sync.sql. Independent OAuth grants
-- for private archive reads. No changes to the phone writer or proposal grants.
BEGIN;
CREATE TABLE IF NOT EXISTS public.threadsave_mcp_clients (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL UNIQUE REFERENCES auth.users(id) ON DELETE CASCADE,
  secret_hash text NOT NULL CHECK (secret_hash ~ '^[0-9a-f]{64}$'),
  redirect_uri text NOT NULL CHECK (
    redirect_uri = 'https://chatgpt.com/connector_platform_oauth_redirect'
    OR redirect_uri ~ '^https://chatgpt\.com/connector/oauth/[A-Za-z0-9_-]{1,160}$'
  ),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.threadsave_mcp_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id uuid NOT NULL REFERENCES public.threadsave_mcp_clients(id) ON DELETE CASCADE,
  resource text NOT NULL,
  scope text NOT NULL CHECK (scope = 'threadsave.read'),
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
CREATE INDEX IF NOT EXISTS threadsave_grants_client ON public.threadsave_mcp_grants(client_id, expires_at);
ALTER TABLE public.threadsave_mcp_clients ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.threadsave_mcp_grants ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.threadsave_mcp_clients, public.threadsave_mcp_grants
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, DELETE ON public.threadsave_mcp_clients TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.threadsave_mcp_grants TO service_role;

CREATE OR REPLACE FUNCTION public.threadsave_mcp_identity(p_hash text, p_resource text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object('owner_id', c.owner_id, 'client_id', c.id)
  FROM public.threadsave_mcp_grants g
  JOIN public.threadsave_mcp_clients c ON c.id = g.client_id
  JOIN auth.users u ON u.id = c.owner_id
  JOIN public.threadsave_archive a ON a.id = 1 AND a.owner_id = c.owner_id
  WHERE g.access_hash = p_hash AND g.resource = p_resource AND g.scope = 'threadsave.read'
    AND g.access_until > now() AND g.expires_at > now()
    AND u.raw_app_meta_data->>'role' = 'admin'
$$;
REVOKE ALL ON FUNCTION public.threadsave_mcp_identity(text,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.threadsave_mcp_identity(text,text) TO service_role;
COMMIT;
