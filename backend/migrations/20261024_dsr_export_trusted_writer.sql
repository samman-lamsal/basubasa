-- Source-only candidate. DO NOT execute on production. Apply only after
-- reviewing/authorizing the installed role topology and separate key handling.
-- Adds write-only gateway for a separately provisioned trusted export writer.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
DO $preflight$
DECLARE artifact_owner text;
BEGIN
 IF to_regclass('public.basubasa_dsr_export_artifacts') IS NULL
    OR to_regclass('public.basubasa_data_subject_requests') IS NULL THEN
   RAISE EXCEPTION 'DSR export schema missing';
 END IF;
 SELECT pg_catalog.pg_get_userbyid(c.relowner) INTO artifact_owner
 FROM pg_catalog.pg_class c
 WHERE c.oid = 'public.basubasa_dsr_export_artifacts'::regclass;
 IF artifact_owner <> CURRENT_USER OR CURRENT_USER = 'socialapp' THEN
   RAISE EXCEPTION 'Trusted export writer migration requires restricted artifact owner';
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles
   WHERE rolname='basubasa_dsr_export_writer' AND rolcanlogin AND NOT rolsuper
   AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolinherit AND NOT rolbypassrls) THEN
   RAISE EXCEPTION 'Restricted trusted writer LOGIN missing';
 END IF;
 IF EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles r
   ON m.member=r.oid WHERE r.rolname='basubasa_dsr_export_writer') THEN
   RAISE EXCEPTION 'Trusted writer must not inherit other role membership';
 END IF;
 IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='socialapp')
    AND (pg_catalog.pg_has_role('socialapp',CURRENT_USER,'MEMBER')
      OR pg_catalog.pg_has_role('socialapp','basubasa_dsr_export_writer','MEMBER')) THEN
   RAISE EXCEPTION 'Web role must not inherit artifact owner or writer';
 END IF;
END $preflight$;

REVOKE ALL ON TABLE public.basubasa_dsr_export_artifacts FROM basubasa_dsr_export_writer;
GRANT USAGE ON SCHEMA public TO basubasa_dsr_export_writer;

CREATE FUNCTION public.basubasa_dsr_export_stage_artifact(
  p_request_id uuid, p_account_id uuid, p_encrypted bytea,
  p_nonce bytea, p_tag bytea, p_plaintext_bytes integer, p_digest char(64)
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $body$
DECLARE r public.basubasa_data_subject_requests%ROWTYPE;
v_now timestamptz;
BEGIN
 IF session_user <> 'basubasa_dsr_export_writer' THEN
   RAISE EXCEPTION 'Dedicated export writer LOGIN required' USING ERRCODE='42501';
 END IF;
 IF p_request_id IS NULL OR p_account_id IS NULL
   OR p_encrypted IS NULL OR octet_length(p_encrypted) < 1
   OR octet_length(p_encrypted) > 4194304
   OR p_nonce IS NULL OR octet_length(p_nonce) <> 12
   OR p_tag IS NULL OR octet_length(p_tag) <> 16
   OR p_plaintext_bytes IS NULL OR p_plaintext_bytes < 1
   OR p_plaintext_bytes > 4194304 OR p_digest IS NULL
   OR btrim(p_digest::text) !~ '^[0-9a-f]{64}$' THEN
   RAISE EXCEPTION 'Invalid encrypted export envelope' USING ERRCODE='22023';
 END IF;
 SELECT * INTO r FROM public.basubasa_data_subject_requests
   WHERE id=p_request_id FOR UPDATE;
 IF NOT FOUND OR r.account_id <> p_account_id OR
   r.request_type NOT IN ('access','portability') OR r.status <> 'processing' THEN
   RAISE EXCEPTION 'Export request unavailable for staging' USING ERRCODE='23514';
 END IF;
 v_now := clock_timestamp();
 INSERT INTO public.basubasa_dsr_export_artifacts (
   request_id,account_id,encrypted_payload,nonce,auth_tag,
   plaintext_bytes,plaintext_sha256,created_at,expires_at
 ) VALUES (p_request_id,p_account_id,p_encrypted,p_nonce,p_tag,
   p_plaintext_bytes,p_digest,v_now,v_now+INTERVAL '7 days');
 -- Existing artifacts cannot be overwritten. If the commit acknowledgment was
 -- lost, trusted reconciliation must inspect the database before any retry.
 RETURN p_request_id;
END $body$;

REVOKE ALL ON FUNCTION public.basubasa_dsr_export_stage_artifact(
  uuid,uuid,bytea,bytea,bytea,integer,char(64)) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.basubasa_dsr_export_stage_artifact(
  uuid,uuid,bytea,bytea,bytea,integer,char(64)) TO basubasa_dsr_export_writer;
COMMIT;
