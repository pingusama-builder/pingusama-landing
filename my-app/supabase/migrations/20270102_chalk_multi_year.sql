-- Accept cross-year schema 1/2 snapshots from paired phones.
-- No row, key, owner, revision or previously accepted payload is rewritten.
BEGIN;
CREATE OR REPLACE FUNCTION public.chalk_publish(p_key_hash text,p_snapshot jsonb,p_payload_hash text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=public,pg_temp AS $fn$
DECLARE r public.chalk_calendar%ROWTYPE; v bigint; iso text;
BEGIN
 SELECT * INTO r FROM public.chalk_calendar WHERE id=1 FOR UPDATE;
 IF r.key_hash IS NULL OR p_key_hash IS DISTINCT FROM r.key_hash THEN RETURN jsonb_build_object('status',401); END IF;
 -- One revision replaces the entire public history. The year is a display
 -- hint, not a restriction on habit creation dates or the days of marks.
 IF jsonb_typeof(p_snapshot) IS DISTINCT FROM 'object' THEN RETURN jsonb_build_object('status',400); END IF;
 IF p_snapshot - ARRAY['schema','device_id','revision','published','year','habits','rows'] <> '{}'::jsonb
    OR jsonb_typeof(p_snapshot->'schema') IS DISTINCT FROM 'number'
    OR p_snapshot->>'schema' NOT IN ('1','2')
    OR jsonb_typeof(p_snapshot->'year') IS DISTINCT FROM 'number'
    OR p_snapshot->>'year' !~ '^[1-9][0-9]{3}$'
    OR jsonb_typeof(p_snapshot->'device_id') IS DISTINCT FROM 'string'
    OR p_snapshot->>'device_id' !~ '^[a-zA-Z0-9_-]{1,64}$'
    OR jsonb_typeof(p_snapshot->'revision') IS DISTINCT FROM 'number'
    OR p_snapshot->>'revision' !~ '^[0-9]{1,16}$'
    OR jsonb_typeof(p_snapshot->'published') IS DISTINCT FROM 'boolean'
    OR jsonb_typeof(p_snapshot->'habits') IS DISTINCT FROM 'array'
    OR jsonb_typeof(p_snapshot->'rows') IS DISTINCT FROM 'array'
 THEN RETURN jsonb_build_object('status',400); END IF;
 IF jsonb_array_length(p_snapshot->'habits') > 2 OR jsonb_array_length(p_snapshot->'rows') > 20000
    OR (p_snapshot->>'published'='false' AND (p_snapshot->'habits'<>'[]'::jsonb OR p_snapshot->'rows'<>'[]'::jsonb))
 THEN RETURN jsonb_build_object('status',400); END IF;
 -- Strict Gregorian validation, including leap days. No timezone conversion.
 BEGIN
  FOR iso IN
   SELECT h->>'since' FROM jsonb_array_elements(p_snapshot->'habits') h
   UNION ALL
   SELECT m->>'day' FROM jsonb_array_elements(p_snapshot->'rows') m
  LOOP
   IF iso IS NULL OR iso !~ '^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}$' THEN RETURN jsonb_build_object('status',400); END IF;
   PERFORM iso::date;
  END LOOP;
 EXCEPTION WHEN datetime_field_overflow OR invalid_datetime_format THEN
  RETURN jsonb_build_object('status',400);
 END;
 v=(p_snapshot->>'revision')::bigint;
 IF v>9007199254740991 THEN RETURN jsonb_build_object('status',400); END IF;
 IF r.device_id IS NOT NULL AND r.device_id IS DISTINCT FROM p_snapshot->>'device_id' THEN RETURN jsonb_build_object('status',409); END IF;
 IF v<r.revision OR (v=r.revision AND p_payload_hash IS DISTINCT FROM r.payload_hash) THEN RETURN jsonb_build_object('status',409); END IF;
 IF v>r.revision THEN
  UPDATE public.chalk_calendar SET device_id=p_snapshot->>'device_id',revision=v,payload=p_snapshot,payload_hash=p_payload_hash,published=(p_snapshot->>'published')::boolean,accepted_at=clock_timestamp() WHERE id=1 RETURNING * INTO r;
 END IF;
 RETURN jsonb_build_object('status',200,'revision',r.revision,'accepted_at',r.accepted_at,'published',r.published);
END $fn$;
REVOKE ALL ON FUNCTION public.chalk_publish(text,jsonb,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.chalk_publish(text,jsonb,text) TO service_role;
COMMIT;
