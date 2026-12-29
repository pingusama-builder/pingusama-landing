-- Apply after 20261229_threadsave_heroes.sql, the two MCP migrations and bench.
-- Neither OAuth client can publish. A reference from the read-only client lets
-- the proposal client name a particular save without gaining library search.
BEGIN;

ALTER TABLE public.threadsave_mcp_clients ADD COLUMN IF NOT EXISTS tbr_seed uuid NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE public.content_proposals
  ADD COLUMN IF NOT EXISTS batch_id uuid,
  ADD COLUMN IF NOT EXISTS batch_position smallint,
  ADD COLUMN IF NOT EXISTS hero_version uuid,
  DROP CONSTRAINT IF EXISTS content_proposals_kind_check,
  DROP CONSTRAINT IF EXISTS content_proposals_tbr_check;
ALTER TABLE public.content_proposals
  ADD CONSTRAINT content_proposals_kind_check CHECK (kind IN ('blog','tinker','tbr')),
  -- The original generated label uses draft.topic for all non-blog items.
  -- Only the batch RPC supplies batch_id, archive code and an optional version.
  ADD CONSTRAINT content_proposals_tbr_check CHECK (
    (kind <> 'tbr' AND batch_id IS NULL AND batch_position IS NULL AND hero_version IS NULL) OR
    (kind = 'tbr' AND batch_id IS NOT NULL AND batch_position IS NOT NULL AND batch_position BETWEEN 0 AND 19
      AND private_source IS NOT NULL
      AND private_source ~ '^[A-Za-z0-9_-]{3,100}$'
      AND draft ?& ARRAY['topic','authors','cover']
      AND jsonb_typeof(draft->'authors') = 'array' AND jsonb_typeof(draft->'cover') = 'string'
      AND (draft->>'cover' = 'none' OR
        (hero_version IS NOT NULL AND draft->>'cover' IN ('flat-front','product-photo'))))
  );
CREATE INDEX IF NOT EXISTS proposals_batch ON public.content_proposals(owner_id,batch_id) WHERE batch_id IS NOT NULL;

-- Replacing the image changes the opaque reference. Rotating the read client
-- invalidates outstanding references. No URL, notes, or image bytes leave here.
CREATE OR REPLACE FUNCTION public.threadsave_tbr_refs(p_owner uuid, p_accepted_at timestamptz)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $fn$
  SELECT coalesce(jsonb_object_agg(a->>'code',jsonb_build_object(
    'ref',substr(encode(sha256(convert_to(concat_ws(':',c.tbr_seed,a->>'code',h.version),'UTF8')),'hex'),1,32),
    'version',h.version)), '{}'::jsonb)
  FROM public.threadsave_archive r
  JOIN public.threadsave_mcp_clients c ON c.owner_id = r.owner_id
  JOIN auth.users u ON u.id = r.owner_id
  CROSS JOIN LATERAL jsonb_array_elements(r.payload->'archives') a
  LEFT JOIN LATERAL public.threadsave_hero_sources(r.payload,NULL) s ON s.archive_code = a->>'code'
  LEFT JOIN public.threadsave_heroes h ON h.owner_id = r.owner_id AND h.archive_code = s.archive_code
    AND h.source_hash = s.source_hash
  WHERE r.id = 1 AND r.owner_id = p_owner AND u.raw_app_meta_data->>'role' = 'admin'
    AND r.accepted_at = p_accepted_at AND a->>'deletedAt' = '0' AND a->>'category' = '書'
$fn$;

-- Preserve distinct editions with known ISBNs. Otherwise compare titles and,
-- when both have bylines, require a shared author.
CREATE OR REPLACE FUNCTION public.bench_book_key(p_text text)
RETURNS text LANGUAGE sql IMMUTABLE SET search_path = '' AS $fn$
  SELECT regexp_replace(lower(normalize(coalesce(p_text,''), NFKC)), '[[:space:][:punct:]《》「」『』]+','','g')
$fn$;

CREATE OR REPLACE FUNCTION public.bench_same_book(d jsonb, isbn text, title text, authors jsonb)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = '' AS $fn$
  SELECT CASE WHEN coalesce(d->>'isbn','') <> '' AND coalesce(isbn,'') <> ''
    THEN d->>'isbn' = isbn
    ELSE public.bench_book_key(d->>'topic') = public.bench_book_key(title)
      AND (jsonb_array_length(d->'authors') = 0 OR coalesce(jsonb_array_length(authors),0) = 0 OR EXISTS (
        SELECT 1 FROM jsonb_array_elements_text(d->'authors') a, jsonb_array_elements_text(authors) b
        WHERE public.bench_book_key(a) = public.bench_book_key(b)
      )) END
$fn$;

CREATE OR REPLACE FUNCTION public.bench_contains_book(shelf jsonb, d jsonb)
RETURNS boolean LANGUAGE sql STABLE SET search_path = '' AS $fn$
  SELECT EXISTS (
    SELECT 1 FROM jsonb_array_elements((shelf->'currentlyReading') || (shelf->'tbr')) e
    LEFT JOIN public.books b ON b.isbn13 = e->>'isbn13' AND e->'selection' IS NULL
    WHERE public.bench_same_book(d, e->>'isbn13',
      coalesce(e#>>'{selection,book,title}',b.title),
      coalesce(e#>'{selection,book,authors}',to_jsonb(b.authors)))
  )
$fn$;

CREATE OR REPLACE FUNCTION public.pingu_submit_tbr(p_owner uuid, p_client uuid, p_books jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
DECLARE
  batch uuid := gen_random_uuid();
  item jsonb;
  r public.content_proposals%ROWTYPE;
  refs jsonb;
  shelf jsonb;
  source_code text;
  version_id uuid;
  d jsonb;
  problem text;
  disposition text;
  used int;
  results jsonb := '[]';
BEGIN
  IF jsonb_typeof(p_books) IS DISTINCT FROM 'array' OR jsonb_array_length(p_books) NOT BETWEEN 1 AND 20
    THEN RETURN jsonb_build_object('error','invalid'); END IF;
  PERFORM 1 FROM public.pingu_mcp_clients c JOIN auth.users u ON u.id = c.owner_id
    WHERE c.id = p_client AND c.owner_id = p_owner AND u.raw_app_meta_data->>'role' = 'admin' FOR UPDATE OF c;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','disconnected'); END IF;
  SELECT count(*) INTO used FROM public.content_proposals
    WHERE client_id = p_client AND received_at > now() - interval '1 hour';
  SELECT public.threadsave_tbr_refs(p_owner,accepted_at) INTO refs
    FROM public.threadsave_archive WHERE id = 1 AND owner_id = p_owner FOR SHARE;
  SELECT data INTO shelf FROM public.bench WHERE key = 'shelf';
  FOR item IN SELECT value FROM jsonb_array_elements(p_books) LOOP
    d := item->'draft';
    problem := NULL;
    disposition := 'received';
    SELECT * INTO r FROM public.content_proposals
      WHERE client_id = p_client AND owner_id = p_owner AND request_key = item->>'key';
    IF FOUND THEN
      IF r.kind <> 'tbr' OR r.fingerprint IS DISTINCT FROM item->>'fingerprint' THEN problem := 'request_conflict';
      ELSE disposition := 'retry'; END IF;
    ELSE
      SELECT key, (value->>'version')::uuid INTO source_code, version_id
        FROM jsonb_each(refs) WHERE value->>'ref' = item->>'ref';
      IF source_code IS NULL THEN problem := 'refresh_source';
      ELSIF d->>'cover' <> 'none' AND version_id IS NULL THEN problem := 'no_thumbnail';
      ELSIF public.bench_contains_book(shelf,d) THEN problem := 'on_shelf';
      ELSE
        SELECT * INTO r FROM public.content_proposals
          WHERE client_id = p_client AND owner_id = p_owner AND kind = 'tbr' AND status IN ('pending','held')
            AND public.bench_same_book(d,draft->>'isbn',draft->>'topic',draft->'authors')
          ORDER BY received_at LIMIT 1;
        IF FOUND THEN disposition := 'already_proposed';
        ELSIF used >= 30 THEN problem := 'rate_limited';
        ELSE
          INSERT INTO public.content_proposals(owner_id,client_id,request_key,fingerprint,kind,draft,
              private_source,private_note,batch_id,batch_position,hero_version)
            VALUES (p_owner,p_client,item->>'key',item->>'fingerprint','tbr',d,
              source_code,item->>'note',batch,(item->>'index')::smallint,version_id)
            RETURNING * INTO r;
          used := used + 1;
        END IF;
      END IF;
    END IF;
    results := results || (jsonb_build_object('index',item->'index') ||
      CASE WHEN problem IS NOT NULL THEN jsonb_build_object('error',problem)
      ELSE jsonb_build_object('proposal_id',r.id,'kind','tbr','status',r.status,
        'batch_id',r.batch_id,'received_at',r.received_at,'result',disposition) END);
  END LOOP;
  RETURN jsonb_build_object('items',results);
END $fn$;

-- An approved book gets an independent, random public key. Never put a private
-- hero URL/version on the shelf or upload a candidate to a public bucket.
CREATE TABLE IF NOT EXISTS public.bench_tbr_covers (
  id uuid PRIMARY KEY,
  jpeg bytea NOT NULL CHECK (octet_length(jpeg) BETWEEN 1 AND 50000)
);
ALTER TABLE public.bench_tbr_covers ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.bench_tbr_covers FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.bench_tbr_cover(p_id uuid)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $fn$
  SELECT encode(jpeg,'base64') FROM public.bench_tbr_covers WHERE id = p_id
$fn$;

-- Keep only live shelf assets, including after moving TBR to Reading. This
-- trigger never touches the independently managed private thumbnail gallery.
CREATE OR REPLACE FUNCTION public.bench_prune_tbr_covers()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
BEGIN
  IF OLD.key = 'shelf' THEN
    DELETE FROM public.bench_tbr_covers c WHERE NOT EXISTS (
      SELECT 1 FROM public.bench s,
        LATERAL jsonb_array_elements((s.data->'tbr') || (s.data->'currentlyReading')) e
      WHERE s.key = 'shelf' AND e#>>'{selection,book,coverAsset,url}' = '/api/bench/tbr-cover/' || c.id::text
    );
  END IF;
  RETURN NULL;
END $fn$;
CREATE OR REPLACE TRIGGER prune_tbr_covers AFTER UPDATE OF data OR DELETE ON public.bench
  FOR EACH ROW EXECUTE FUNCTION public.bench_prune_tbr_covers();

-- Both the single and multiple approval paths use this transaction. The caller
-- can select saved revisions only. A stale/duplicate book stays reviewable.
CREATE OR REPLACE FUNCTION public.pingu_approve_tbr(p_owner uuid, p_items jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $fn$
DECLARE
  shelf jsonb;
  snapshot jsonb;
  item jsonb;
  r public.content_proposals%ROWTYPE;
  results jsonb := '[]';
  problem text;
  d jsonb;
  book_id uuid;
  isbn text;
  asset jsonb;
  cover_url text;
  img bytea;
  entry jsonb;
  added int := 0;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM auth.users WHERE id = p_owner AND raw_app_meta_data->>'role' = 'admin')
    THEN RETURN jsonb_build_object('error','forbidden'); END IF;
  IF jsonb_typeof(p_items) IS DISTINCT FROM 'array' OR jsonb_array_length(p_items) NOT BETWEEN 1 AND 20
    THEN RETURN jsonb_build_object('error','invalid'); END IF;
  SELECT payload INTO snapshot FROM public.threadsave_archive WHERE id = 1 AND owner_id = p_owner FOR SHARE;
  SELECT data INTO shelf FROM public.bench WHERE key = 'shelf' FOR UPDATE;
  IF jsonb_typeof(shelf->'tbr') IS DISTINCT FROM 'array'
    OR jsonb_typeof(shelf->'currentlyReading') IS DISTINCT FROM 'array'
    THEN RETURN jsonb_build_object('error','shelf_unavailable'); END IF;

  FOR item IN SELECT value FROM jsonb_array_elements(p_items) LOOP
    problem := NULL;
    SELECT * INTO r FROM public.content_proposals
      WHERE owner_id = p_owner AND id = (item->>'id')::uuid AND kind = 'tbr' FOR UPDATE;
    d := r.draft;
    IF NOT FOUND OR r.status <> 'pending' OR r.revision IS DISTINCT FROM (item->>'revision')::int
      THEN problem := 'stale';
    ELSIF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(snapshot->'archives') a
      WHERE a->>'code' = r.private_source AND a->>'category' = '書' AND a->>'deletedAt' = '0')
      THEN problem := 'source_changed';
    ELSIF public.bench_contains_book(shelf,d) THEN problem := 'on_shelf';
    ELSIF jsonb_array_length(shelf->'tbr') + jsonb_array_length(shelf->'currentlyReading') >= 100
      THEN problem := 'shelf_full';
    ELSIF d->>'cover' <> 'none' THEN
      SELECT h.jpeg INTO img FROM public.threadsave_heroes h
        JOIN public.threadsave_hero_sources(snapshot,r.private_source) s USING (archive_code,source_hash)
        WHERE h.owner_id = p_owner AND h.archive_code = r.private_source AND h.version = r.hero_version;
      IF img IS NULL THEN problem := 'cover_changed'; END IF;
    END IF;
    IF problem IS NOT NULL THEN
      results := results || jsonb_build_object('id',item->>'id','error',problem);
      CONTINUE;
    END IF;

    book_id := gen_random_uuid();
    isbn := nullif(d->>'isbn','');
    asset := NULL;
    cover_url := NULL;
    IF d->>'cover' <> 'none' THEN
      INSERT INTO public.bench_tbr_covers(id,jpeg) VALUES (book_id,img);
      cover_url := '/api/bench/tbr-cover/' || book_id::text;
      asset := jsonb_build_object(
        'editionKey',coalesce('isbn:' || isbn,'manual:manual:' || book_id::text),
        'status','available','source','manual','format',d->>'cover',
        'checkedAt',now(),'sha256',encode(sha256(img),'hex'),'url',cover_url);
    END IF;
    -- Whitelist public fields. Never spread the saved proposal or its source
    -- into JSON rendered on the homepage.
    entry := jsonb_build_object('isbn13',coalesce(isbn,''),'note','',
      'selection',jsonb_build_object('source','manual','match','manual','language','unknown',
        'book',jsonb_build_object('googleBooksId','manual:' || book_id::text,
          'title',d->>'topic','authors',d->'authors','publisher',nullif(d->>'publisher',''),
          'isbn13',isbn,'subtitle',NULL,'publishedDate',NULL,'pageCount',NULL,'isbn10',NULL,
          'infoLink',NULL,'thumbnail',NULL,'coverUrl',cover_url,'coverSource',NULL)
        || CASE WHEN asset IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('coverAsset',asset) END));
    shelf := jsonb_set(shelf,'{tbr}',(shelf->'tbr') || entry);
    UPDATE public.content_proposals SET status = 'published', published_slug = book_id::text,
      opened_at = coalesce(opened_at,now()), updated_at = now(), decided_at = now(), revision = revision + 1
      WHERE id = r.id;
    added := added + 1;
    results := results || jsonb_build_object('id',r.id,'status','published','slug',book_id);
  END LOOP;
  IF added > 0 THEN
    -- A pre-existing Bench editor must not silently undo an approval.
    UPDATE public.bench SET data = jsonb_set(shelf,'{tbrGeneration}',to_jsonb(gen_random_uuid())),
      updated_at = greatest(clock_timestamp(),updated_at + interval '1 millisecond') WHERE key = 'shelf';
  END IF;
  RETURN jsonb_build_object('items',results);
END $fn$;

REVOKE ALL ON FUNCTION public.bench_book_key(text),public.bench_same_book(jsonb,text,text,jsonb),
  public.bench_contains_book(jsonb,jsonb),public.bench_prune_tbr_covers()
  FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.threadsave_tbr_refs(uuid,timestamptz),
  public.bench_tbr_cover(uuid),public.pingu_submit_tbr(uuid,uuid,jsonb),public.pingu_approve_tbr(uuid,jsonb)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.threadsave_tbr_refs(uuid,timestamptz),
  public.bench_tbr_cover(uuid),public.pingu_submit_tbr(uuid,uuid,jsonb),public.pingu_approve_tbr(uuid,jsonb)
  TO service_role;
COMMIT;
