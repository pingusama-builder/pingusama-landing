-- Single-owner library. Keep the original phone snapshot and text RPC unchanged.
BEGIN;
CREATE TABLE IF NOT EXISTS public.threadsave_heroes (
  owner_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  archive_code text NOT NULL CHECK (archive_code ~ '^[A-Za-z0-9_-]{3,100}$'),
  source_hash bytea NOT NULL CHECK (octet_length(source_hash) = 32),
  version uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  jpeg bytea NOT NULL CHECK (octet_length(jpeg) BETWEEN 1 AND 50000),
  bytes integer GENERATED ALWAYS AS (octet_length(jpeg)) STORED,
  sha256 text GENERATED ALWAYS AS (encode(sha256(jpeg), 'hex')) STORED,
  accepted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (owner_id, archive_code)
);
ALTER TABLE public.threadsave_heroes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.threadsave_heroes FROM PUBLIC, anon, authenticated, service_role;

-- Same rule as the phone: match the root by code, ignore video and replies,
-- and ignore the expiring signature. Never store a second copy of a media URL.
CREATE OR REPLACE FUNCTION public.threadsave_hero_sources(p_snapshot jsonb, p_code text)
RETURNS TABLE (archive_code text, source_hash bytea)
LANGUAGE sql IMMUTABLE SET search_path = '' AS $fn$
  SELECT a->>'code', sha256(convert_to(split_part(split_part(hero.url,'?',1),'#',1),'UTF8'))
  FROM jsonb_array_elements(p_snapshot->'archives') a
  CROSS JOIN LATERAL (
    SELECT m->>'url' AS url FROM jsonb_array_elements(a->'posts') p
    CROSS JOIN LATERAL jsonb_array_elements(p->'media') WITH ORDINALITY AS media(m,idx)
    WHERE p->>'code' = a->>'code' AND m->>'kind' = 'image'
    ORDER BY idx LIMIT 1
  ) hero
  WHERE a->>'deletedAt' = '0' AND (p_code IS NULL OR a->>'code' = p_code)
    AND length(hero.url) > 0
$fn$;

-- Authenticate before asking the image decoder to process a request.
CREATE OR REPLACE FUNCTION public.threadsave_hero_paired(p_key_hash text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $fn$
  SELECT EXISTS (
    SELECT 1 FROM public.threadsave_archive r JOIN auth.users u ON u.id = r.owner_id
    WHERE r.id = 1 AND r.key_hash = p_key_hash AND u.raw_app_meta_data->>'role' = 'admin'
  )
$fn$;

CREATE OR REPLACE FUNCTION public.threadsave_put_hero(
  p_key_hash text, p_device text, p_revision bigint, p_code text, p_sha256 text, p_jpeg text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
DECLARE
  r public.threadsave_archive%ROWTYPE;
  h public.threadsave_heroes%ROWTYPE;
  source bytea;
  incoming bytea;
  used bigint;
BEGIN
  -- Same lock as publish/rotate/revoke. Recheck after any wait and hold
  -- through the quota calculation and replacement, even for different codes.
  SELECT * INTO r FROM public.threadsave_archive WHERE id = 1 FOR UPDATE;
  IF NOT FOUND OR r.key_hash IS NULL OR p_key_hash IS DISTINCT FROM r.key_hash
    OR NOT EXISTS (SELECT 1 FROM auth.users WHERE id = r.owner_id AND raw_app_meta_data->>'role' = 'admin')
    THEN RETURN jsonb_build_object('status',401); END IF;
  IF r.device_id IS NULL OR r.device_id IS DISTINCT FROM p_device
    OR r.revision < 1 OR p_revision IS DISTINCT FROM r.revision
    THEN RETURN jsonb_build_object('status',409); END IF;
  SELECT s.source_hash INTO source FROM public.threadsave_hero_sources(r.payload,p_code) s
    WHERE s.archive_code = p_code;
  IF source IS NULL THEN RETURN jsonb_build_object('status',409); END IF;
  IF length(p_jpeg) > 66668 THEN RETURN jsonb_build_object('status',413); END IF;
  incoming := decode(p_jpeg,'base64');
  IF octet_length(incoming) > 50000 THEN RETURN jsonb_build_object('status',413); END IF;
  IF incoming IS NULL OR substring(incoming,1,3) <> decode('ffd8ff','hex')
    OR encode(sha256(incoming),'hex') IS DISTINCT FROM p_sha256
    THEN RETURN jsonb_build_object('status',400); END IF;

  SELECT * INTO h FROM public.threadsave_heroes WHERE owner_id = r.owner_id AND archive_code = p_code;
  IF h.source_hash IS DISTINCT FROM source OR h.sha256 IS DISTINCT FROM p_sha256 THEN
    SELECT coalesce(sum(bytes),0) INTO used FROM public.threadsave_heroes;
    IF used - coalesce(h.bytes,0) + octet_length(incoming) > 50000000
      THEN RETURN jsonb_build_object('status',507); END IF;
    INSERT INTO public.threadsave_heroes(owner_id,archive_code,source_hash,jpeg)
      VALUES (r.owner_id,p_code,source,incoming)
      ON CONFLICT (owner_id,archive_code) DO UPDATE
        SET jpeg = excluded.jpeg, source_hash = excluded.source_hash,
            version = excluded.version, accepted_at = excluded.accepted_at
      RETURNING * INTO h;
  END IF;
  RETURN jsonb_build_object('status',200,'archive_code',h.archive_code,'revision',r.revision,
    'sha256',h.sha256,'bytes',h.bytes,'accepted_at',h.accepted_at);
END $fn$;

-- No image data in a list. Refuse to mix two different text snapshots.
CREATE OR REPLACE FUNCTION public.threadsave_hero_index(p_owner uuid, p_accepted_at timestamptz)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $fn$
  SELECT jsonb_build_object(
    'versions', coalesce((
      SELECT jsonb_object_agg(h.archive_code,h.version)
      FROM public.threadsave_hero_sources(r.payload,NULL) s
      JOIN public.threadsave_heroes h USING (archive_code,source_hash)
      WHERE h.owner_id = r.owner_id
    ),'{}'::jsonb),
    'used_bytes', (SELECT coalesce(sum(bytes),0) FROM public.threadsave_heroes WHERE owner_id = r.owner_id)
  )
  FROM public.threadsave_archive r JOIN auth.users u ON u.id = r.owner_id
  WHERE r.id = 1 AND r.owner_id = p_owner AND u.raw_app_meta_data->>'role' = 'admin'
    AND r.accepted_at IS NOT DISTINCT FROM p_accepted_at
$fn$;

-- A version is a cache buster, never a bearer credential. Recheck active
-- membership and source on every read, including after a deletion/replacement.
CREATE OR REPLACE FUNCTION public.threadsave_get_hero(p_owner uuid, p_version uuid)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $fn$
  SELECT encode(h.jpeg,'base64')
  FROM public.threadsave_heroes h JOIN public.threadsave_archive r ON r.owner_id = h.owner_id
  JOIN auth.users u ON u.id = r.owner_id
  WHERE r.id = 1 AND r.owner_id = p_owner AND h.version = p_version
    AND u.raw_app_meta_data->>'role' = 'admin'
    AND EXISTS (SELECT 1 FROM public.threadsave_hero_sources(r.payload,h.archive_code) s
                WHERE s.source_hash = h.source_hash)
$fn$;

REVOKE ALL ON FUNCTION public.threadsave_hero_sources(jsonb,text) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.threadsave_hero_paired(text), public.threadsave_put_hero(text,text,bigint,text,text,text),
  public.threadsave_hero_index(uuid,timestamptz), public.threadsave_get_hero(uuid,uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.threadsave_hero_paired(text), public.threadsave_put_hero(text,text,bigint,text,text,text),
  public.threadsave_hero_index(uuid,timestamptz), public.threadsave_get_hero(uuid,uuid)
  TO service_role;
COMMIT;
