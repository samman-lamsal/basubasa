-- Signed identity-aware visibility binding for the disposable identity canary.
-- The active source gate keeps the legacy reader selected until this function,
-- its grants and the identity migration are independently accepted.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
DO $guard$
BEGIN
  IF current_database() <> 'basubasa_completion_lab'
     OR inet_server_addr() IS NOT NULL
     OR current_setting('server_version_num')::int NOT BETWEEN 180000 AND 189999
  THEN RAISE EXCEPTION 'Disposable private PostgreSQL 18 lab required'; END IF;
  IF to_regrole('basubasa_read_owner') IS NULL OR to_regrole('socialapp') IS NULL
  THEN RAISE EXCEPTION 'Comment reader roles are required'; END IF;
END;
$guard$;


GRANT EXECUTE ON FUNCTION public.basubasa_comment_visibility_v2(uuid,uuid) TO basubasa_read_owner;
CREATE OR REPLACE FUNCTION public.basubasa_visibility_capability_v3(p_body text,p_mac text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path=pg_catalog,public AS $fn$
DECLARE d jsonb; k bytea; op text; aid uuid; sid uuid; pid uuid; cid uuid;
  av integer; lim integer; deadline bigint; ct timestamptz; purpose text; decision text; rows_json jsonb;
BEGIN
  SELECT secret INTO k FROM basubasa_read_private.proof_key WHERE singleton=true;
  IF k IS NULL OR p_body IS NULL OR octet_length(p_body)>2048 OR p_mac IS NULL OR length(p_mac)<>64
     OR p_mac !~ '^[0-9a-f]{64}$' OR encode(public.hmac(convert_to(p_body,'UTF8'),k,'sha256'),'hex')<>lower(p_mac)
  THEN RETURN jsonb_build_object('outcome','invalid'); END IF;
  BEGIN
    d:=p_body::jsonb;
    IF jsonb_typeof(d)<>'array' OR jsonb_array_length(d)<>11 OR d->>0 IS DISTINCT FROM 'basubasa-read-v2'
    THEN RETURN jsonb_build_object('outcome','invalid'); END IF;
    op:=d->>1; aid:=(d->>2)::uuid; sid:=(d->>3)::uuid; av:=(d->>4)::integer; pid:=(d->>5)::uuid;
    purpose:=d->>6; ct:=(d->>7)::timestamptz; cid:=(d->>8)::uuid; lim:=(d->>9)::integer; deadline:=(d->>10)::bigint;
  EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR invalid_datetime_format OR datetime_field_overflow
  THEN RETURN jsonb_build_object('outcome','invalid'); END;
  IF op IS DISTINCT FROM 'visibility' OR purpose IS NULL OR purpose NOT IN ('private','read','interact')
     OR pid IS NULL OR lim IS NOT NULL OR ct IS NOT NULL OR cid IS NOT NULL OR deadline IS NULL
     OR deadline<=floor(extract(epoch FROM clock_timestamp()))::bigint
     OR deadline>floor(extract(epoch FROM clock_timestamp()))::bigint+30
  THEN RETURN jsonb_build_object('outcome','invalid'); END IF;
  IF aid IS NULL THEN
    IF purpose='interact' OR sid IS NOT NULL OR av IS NOT NULL THEN RETURN jsonb_build_object('outcome','invalid'); END IF;
  ELSE
    IF sid IS NULL OR av IS NULL OR av<0 OR NOT EXISTS(
      SELECT 1 FROM public.accounts a JOIN public.sessions s ON s.account_id=a.id
       WHERE a.id=aid AND s.id=sid AND a.auth_version=av AND a.status IN ('active','restricted')
         AND a.email_verified_at IS NOT NULL AND a.deactivated_at IS NULL AND a.deletion_requested_at IS NULL
         AND (a.suspended_until IS NULL OR a.suspended_until<=clock_timestamp())
         AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp())
    THEN RETURN jsonb_build_object('outcome','invalid'); END IF;
  END IF;
  decision:=public.basubasa_comment_visibility_v2(pid,aid);
  IF deadline<=floor(extract(epoch FROM clock_timestamp()))::bigint OR (aid IS NOT NULL AND NOT EXISTS(
    SELECT 1 FROM public.accounts a JOIN public.sessions s ON s.account_id=a.id
     WHERE a.id=aid AND s.id=sid AND a.auth_version=av AND a.status IN ('active','restricted')
       AND a.email_verified_at IS NOT NULL AND a.deactivated_at IS NULL AND a.deletion_requested_at IS NULL
       AND (a.suspended_until IS NULL OR a.suspended_until<=clock_timestamp())
       AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()))
  THEN RETURN jsonb_build_object('outcome','invalid'); END IF;
  IF decision='blocked' AND purpose<>'interact' THEN decision:='hidden'; END IF;
  IF decision IS NULL OR decision NOT IN ('allow','hidden','blocked') THEN
    RETURN jsonb_build_object('outcome','invalid');
  END IF;
  RETURN jsonb_build_object('outcome','ok','decision',decision);
END;
$fn$;
ALTER FUNCTION public.basubasa_visibility_capability_v3(text,text) OWNER TO basubasa_read_owner;
REVOKE ALL ON FUNCTION public.basubasa_visibility_capability_v3(text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.basubasa_visibility_capability_v3(text,text) TO socialapp;
COMMIT;
