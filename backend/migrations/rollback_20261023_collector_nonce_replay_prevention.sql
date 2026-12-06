-- Rollback: Collector nonce replay prevention table and cleanup function
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DROP FUNCTION IF EXISTS public.basubasa_cleanup_expired_nonces();
DROP TABLE IF EXISTS public.basubasa_collector_nonces;

COMMIT;
