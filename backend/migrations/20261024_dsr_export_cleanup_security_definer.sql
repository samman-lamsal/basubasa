-- Basubasa DSR export artifact cleanup: restricted SECURITY DEFINER boundary.
-- REVIEW/ISOLATED PG18 ACCEPTANCE ONLY. Never apply to production automatically.
-- Must run by an independently approved owner role which does NOT belong to socialapp.
-- Requires the exact worker LOGIN role to have been provisioned/reviewed separately.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
DO $preflight$
DECLARE artifact_owner text;
BEGIN
 IF to_regclass('public.basubasa_dsr_export_artifacts') IS NULL THEN
   RAISE EXCEPTION 'DSR artifact table missing';
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles
                WHERE rolname = 'basubasa_dsr_export_worker'
                  AND rolcanlogin AND NOT rolsuper AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolinherit) THEN
   RAISE EXCEPTION 'Dedicated, restricted DSR worker LOGIN missing';
 END IF;
 SELECT pg_catalog.pg_get_userbyid(c.relowner) INTO artifact_owner
 FROM pg_catalog.pg_class c
 WHERE c.oid = 'public.basubasa_dsr_export_artifacts'::regclass;
 IF artifact_owner <> CURRENT_USER THEN
   RAISE EXCEPTION 'Migration must be executed by DSR artifact owner';
 END IF;
 IF CURRENT_USER = 'socialapp' OR
    (EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='socialapp')
     AND pg_catalog.pg_has_role('socialapp',CURRENT_USER,'MEMBER')) THEN
   RAISE EXCEPTION 'Refuse definer owned by web role';
 END IF;
 IF EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m
   JOIN pg_catalog.pg_roles r ON m.member=r.oid
   WHERE r.rolname='basubasa_dsr_export_worker') THEN
   RAISE EXCEPTION 'DSR worker must not be member of any role';
 END IF;
 IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='socialapp')
    AND pg_catalog.pg_has_role('socialapp','basubasa_dsr_export_worker','MEMBER') THEN
   RAISE EXCEPTION 'Web role must not inherit worker authority';
 END IF;
END $preflight$;

-- No direct artifact-table write or read privileges for retention worker.
REVOKE ALL ON TABLE public.basubasa_dsr_export_artifacts
 FROM basubasa_dsr_export_worker;

CREATE FUNCTION public.basubasa_dsr_export_cleanup_count(p_limit integer)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $body$
DECLARE n integer;
BEGIN
 IF session_user <> 'basubasa_dsr_export_worker' THEN
   RAISE EXCEPTION 'Dedicated export worker login required' USING ERRCODE='42501';
 END IF;
 IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100 THEN
   RAISE EXCEPTION 'Invalid cleanup limit' USING ERRCODE='22023';
 END IF;
 SELECT count(*)::integer INTO n FROM (
   SELECT request_id FROM public.basubasa_dsr_export_artifacts
   WHERE expires_at <= pg_catalog.clock_timestamp()
   ORDER BY expires_at,request_id LIMIT p_limit
 ) AS bounded;
 RETURN n;
END $body$;

CREATE FUNCTION public.basubasa_dsr_export_cleanup_delete(p_limit integer)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $body$
DECLARE n integer;
BEGIN
 IF session_user <> 'basubasa_dsr_export_worker' THEN
   RAISE EXCEPTION 'Dedicated export worker login required' USING ERRCODE='42501';
 END IF;
 IF p_limit IS NULL OR p_limit < 1 OR p_limit > 100 THEN
   RAISE EXCEPTION 'Invalid cleanup limit' USING ERRCODE='22023';
 END IF;
 WITH target AS (
   SELECT request_id FROM public.basubasa_dsr_export_artifacts
   WHERE expires_at <= pg_catalog.clock_timestamp()
   ORDER BY expires_at,request_id LIMIT p_limit FOR UPDATE SKIP LOCKED
 ), deleted AS (
   DELETE FROM public.basubasa_dsr_export_artifacts a
   USING target WHERE a.request_id=target.request_id
     AND a.expires_at<=pg_catalog.clock_timestamp()
   RETURNING a.request_id
 )
 SELECT count(*)::integer INTO n FROM deleted;
 RETURN n;
END $body$;

-- The worker can resolve functions in public, but has no artifact-table grants.
GRANT USAGE ON SCHEMA public TO basubasa_dsr_export_worker;

-- PostgreSQL defaults to granting EXECUTE on new functions to PUBLIC.
REVOKE ALL ON FUNCTION public.basubasa_dsr_export_cleanup_count(integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.basubasa_dsr_export_cleanup_delete(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.basubasa_dsr_export_cleanup_count(integer)
 TO basubasa_dsr_export_worker;
GRANT EXECUTE ON FUNCTION public.basubasa_dsr_export_cleanup_delete(integer)
 TO basubasa_dsr_export_worker;
COMMIT;
