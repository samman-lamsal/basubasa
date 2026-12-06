-- Collector nonce replay prevention table.
-- Used by the collector signed authorization service to prevent
-- replay attacks across multiple API worker processes.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE IF NOT EXISTS public.basubasa_collector_nonces (
  nonce varchar(64) PRIMARY KEY,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS basubasa_collector_nonces_expiry_idx
  ON public.basubasa_collector_nonces(expires_at);

-- Cleanup function for expired nonces (run periodically by worker)
CREATE OR REPLACE FUNCTION public.basubasa_cleanup_expired_nonces()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
DECLARE
  cleaned integer;
BEGIN
  DELETE FROM public.basubasa_collector_nonces
  WHERE expires_at < clock_timestamp() - INTERVAL '10 minutes';
  GET DIAGNOSTICS cleaned = ROW_COUNT;
  RETURN cleaned;
END;
$fn$;

REVOKE ALL ON FUNCTION public.basubasa_cleanup_expired_nonces() FROM PUBLIC;

DO $grants$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'socialapp') THEN
    GRANT SELECT, INSERT ON public.basubasa_collector_nonces TO socialapp;
    GRANT EXECUTE ON FUNCTION public.basubasa_cleanup_expired_nonces() TO socialapp;
  END IF;
END $grants$;

COMMIT;
