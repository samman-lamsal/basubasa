-- Forward-only, unapplied. No role/ACL provisioning in this migration.
-- Requires accounts/posts/stories/story_highlights/reel_comments and their
-- existing ownership/attachment guards. Runtime must NOT own these objects.
-- Minimum separately reviewed privileges: API SELECT/INSERT and UPDATE(result_id)
-- on this receipt table; cleanup SELECT/DELETE only. No PUBLIC table privileges,
-- no TRUNCATE, DDL, trigger disable, superuser, BYPASSRLS or ownership for runtime.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
CREATE TABLE public.basubasa_create_requests (
 account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
 request_key uuid NOT NULL,
 operation text NOT NULL CHECK(operation IN ('post_create','story_create','highlight_create','reel_comment_create')),
 payload_hash text NOT NULL CHECK(payload_hash ~ '^[0-9a-f]{64}$'),
 result_id uuid,
 created_at timestamptz NOT NULL,
 retry_until timestamptz NOT NULL,
 expires_at timestamptz NOT NULL,
 PRIMARY KEY(account_id,request_key)
);
CREATE INDEX basubasa_create_requests_expiry ON public.basubasa_create_requests(expires_at,account_id,request_key);

CREATE FUNCTION public.basubasa_create_request_guard_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $fn$
DECLARE issued timestamptz; now_at timestamptz:=clock_timestamp();
BEGIN
 IF TG_OP='DELETE' THEN
   -- Account erasure cascades remove only that account's receipt metadata.
   -- Normal cleanup cannot delete an unexpired receipt and reopen its key.
   IF OLD.expires_at>now_at AND EXISTS(SELECT 1 FROM public.accounts WHERE id=OLD.account_id) THEN
     RAISE EXCEPTION 'CREATE_RECEIPT_ACTIVE' USING ERRCODE='23514';
   END IF;
   RETURN OLD;
 END IF;
 IF TG_OP='UPDATE' THEN
   IF (NEW.account_id,NEW.request_key,NEW.operation,NEW.payload_hash,NEW.created_at,NEW.retry_until,NEW.expires_at)
      IS DISTINCT FROM (OLD.account_id,OLD.request_key,OLD.operation,OLD.payload_hash,OLD.created_at,OLD.retry_until,OLD.expires_at)
      OR OLD.result_id IS NOT NULL OR NEW.result_id IS NULL THEN
     RAISE EXCEPTION 'CREATE_RECEIPT_IMMUTABLE' USING ERRCODE='23514';
   END IF;
 ELSE
   IF NEW.request_key::text !~ '^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' OR NEW.result_id IS NOT NULL THEN
     RAISE EXCEPTION 'CREATE_KEY_INVALID' USING ERRCODE='23514';
   END IF;
   issued:=to_timestamp((('x'||substr(replace(NEW.request_key::text,'-',''),1,12))::bit(48)::bigint)::double precision/1000.0);
   NEW.created_at:=now_at;
   NEW.expires_at:=issued+INTERVAL '7 days';
   NEW.retry_until:=issued+CASE WHEN NEW.operation='story_create' THEN INTERVAL '24 hours' ELSE INTERVAL '7 days' END;
   IF issued>now_at+INTERVAL '30 seconds' THEN
     RAISE EXCEPTION 'CREATE_KEY_EXPIRED' USING ERRCODE='23514';
   END IF;
 END IF;
 IF NEW.retry_until<=now_at THEN RAISE EXCEPTION 'CREATE_KEY_EXPIRED' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $fn$;
CREATE TRIGGER basubasa_create_request_guard BEFORE INSERT OR UPDATE OR DELETE
 ON public.basubasa_create_requests FOR EACH ROW EXECUTE FUNCTION public.basubasa_create_request_guard_v1();

-- A claim cannot commit without its object. Notifications/object/receipt share
-- the application's existing transaction; a failed constraint rolls all back.
CREATE FUNCTION public.basubasa_create_request_complete_v1() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,public AS $fn$
DECLARE r public.basubasa_create_requests%ROWTYPE; owned boolean:=false;
BEGIN
 SELECT * INTO r FROM public.basubasa_create_requests
 WHERE account_id=NEW.account_id AND request_key=NEW.request_key;
 IF NOT FOUND THEN RETURN NULL; END IF; -- permitted expired cleanup/account erasure
 IF r.result_id IS NULL OR r.retry_until<=clock_timestamp() THEN
   RAISE EXCEPTION 'CREATE_RECEIPT_INCOMPLETE_OR_EXPIRED' USING ERRCODE='23514';
 END IF;
 CASE r.operation
 WHEN 'post_create' THEN SELECT EXISTS(SELECT 1 FROM public.posts WHERE id=r.result_id AND account_id=r.account_id) INTO owned;
 WHEN 'story_create' THEN SELECT EXISTS(SELECT 1 FROM public.stories WHERE id=r.result_id AND account_id=r.account_id) INTO owned;
 WHEN 'highlight_create' THEN SELECT EXISTS(SELECT 1 FROM public.story_highlights WHERE id=r.result_id AND account_id=r.account_id) INTO owned;
 WHEN 'reel_comment_create' THEN SELECT EXISTS(SELECT 1 FROM public.reel_comments WHERE id=r.result_id AND account_id=r.account_id) INTO owned;
 ELSE RAISE EXCEPTION 'CREATE_OPERATION_INVALID' USING ERRCODE='23514';
 END CASE;
 IF NOT owned THEN RAISE EXCEPTION 'CREATE_RECEIPT_OWNER_MISMATCH' USING ERRCODE='23514'; END IF;
 RETURN NULL;
END $fn$;
CREATE CONSTRAINT TRIGGER basubasa_create_request_complete
 AFTER INSERT OR UPDATE ON public.basubasa_create_requests DEFERRABLE INITIALLY DEFERRED
 FOR EACH ROW EXECUTE FUNCTION public.basubasa_create_request_complete_v1();
COMMIT;
