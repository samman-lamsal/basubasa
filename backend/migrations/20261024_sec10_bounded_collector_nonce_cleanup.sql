-- SEC-10 review-only forward migration. Execute ONLY after separately authorized isolated PG18 acceptance.
-- Existing function is SECURITY DEFINER; bound it to one 100-row batch per call.
-- This migration DOES NOT change function ownership, grants or caller permissions.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
CREATE OR REPLACE FUNCTION public.basubasa_cleanup_expired_nonces()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE cleaned integer;
BEGIN
  WITH target AS (
    SELECT nonce FROM public.basubasa_collector_nonces
    WHERE expires_at < clock_timestamp() - INTERVAL '10 minutes'
    ORDER BY expires_at, nonce LIMIT 100
    FOR UPDATE SKIP LOCKED
  )
  DELETE FROM public.basubasa_collector_nonces n USING target
  WHERE n.nonce = target.nonce;
  GET DIAGNOSTICS cleaned = ROW_COUNT;
  RETURN cleaned;
END;
$fn$;
COMMIT;
