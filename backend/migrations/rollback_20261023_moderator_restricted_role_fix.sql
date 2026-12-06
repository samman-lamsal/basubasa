-- Rollback: Restricted-role FOR SHARE authorization functions
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DROP FUNCTION IF EXISTS public.basubasa_lock_account_for_share(uuid);
DROP FUNCTION IF EXISTS public.basubasa_lock_session_for_share(uuid, uuid);

COMMIT;
