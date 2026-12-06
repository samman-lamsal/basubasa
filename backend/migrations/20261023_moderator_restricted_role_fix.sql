-- Fix: Restricted-role FOR SHARE authorization.
-- Creates narrowly scoped SECURITY DEFINER functions that allow the restricted
-- runtime role (socialapp) to acquire FOR SHARE locks on accounts and sessions
-- for moderator authorization checks, without granting broad UPDATE or FOR
-- SHARE privileges on those tables.
--
-- Security properties:
-- 1. search_path is pinned to pg_catalog,public (prevents schema injection)
-- 2. EXECUTE is revoked from PUBLIC and granted only to socialapp
-- 3. Functions are owned by the migration/superuser role
-- 4. Functions perform only FOR SHARE (shared lock), never FOR UPDATE
-- 5. No parameters accept SQL fragments — only typed UUID inputs
-- 6. Return types match exact column sets needed by the JS caller
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- ============================================================================
-- Function 1: Lock and return account row for moderator verification.
-- Returns the same column set as the original FOR SHARE query in
-- moderationActorTransactionGuard.js. The JS caller validates the returned
-- values itself — this function only acquires the lock and returns raw data.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.basubasa_lock_account_for_share(
  p_account_id uuid
)
RETURNS TABLE(
  id uuid,
  role varchar,
  status varchar,
  auth_version integer,
  deactivated_at timestamptz,
  deletion_requested_at timestamptz
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public
VOLATILE
AS $$
  SELECT a.id, a.role, a.status, a.auth_version, a.deactivated_at, a.deletion_requested_at
    FROM public.accounts a
    WHERE a.id = p_account_id
    FOR SHARE;
$$;

-- ============================================================================
-- Function 2: Lock and return session row for moderator session verification.
-- ============================================================================
CREATE OR REPLACE FUNCTION public.basubasa_lock_session_for_share(
  p_session_id uuid,
  p_account_id uuid
)
RETURNS TABLE(
  id uuid
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, public
VOLATILE
AS $$
  SELECT s.id
    FROM public.sessions s
    WHERE s.id = p_session_id
      AND s.account_id = p_account_id
      AND s.revoked_at IS NULL
      AND s.expires_at > clock_timestamp()
    FOR SHARE;
$$;

-- Restrict access: revoke from PUBLIC, grant only to the runtime role.
REVOKE ALL ON FUNCTION public.basubasa_lock_account_for_share(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.basubasa_lock_session_for_share(uuid, uuid) FROM PUBLIC;

DO $grants$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'socialapp') THEN
    GRANT EXECUTE ON FUNCTION public.basubasa_lock_account_for_share(uuid) TO socialapp;
    GRANT EXECUTE ON FUNCTION public.basubasa_lock_session_for_share(uuid, uuid) TO socialapp;
  END IF;
END $grants$;

COMMIT;
