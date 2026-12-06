-- 20261105 REVIEW ONLY: promotion candidate of
--   review_proposals/20261023_media_review_capability_V4_REVIEW_ONLY.sql (sha256 b33a6bd90e68c433e01e2efb4d4d91c30bfbe2d20cb1ea28f868d591b2ece019)
-- with the reviewed identifiers bound: owner basubasa_media_review_owner, runtime socialapp.
-- NOT APPROVED FOR PRODUCTION. Required by routes/mediaReview.js (basubasa_media_review_authorize_v1 /
-- basubasa_media_review_live_v1) and by 20261105_runtime_social_privileges, whose runtime
-- public_delivery_status grant is only safe with these triggers installed.
-- Provision first (separately reviewed):
--   CREATE ROLE basubasa_media_review_owner NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
--   pgcrypto installed in a locked basubasa_crypto schema; the 32-byte key inserted separately.
-- Accepted in the disposable PG18 lab (tools/final-backend-pg18-20261102/run.py): SQL permit/guard
-- negatives and genuine /api/media-review HTTP with an in-memory R2 double.
-- REVIEW / DISPOSABLE CLONE ONLY. No automatic production installation.
-- Replace basubasa_media_review_owner and socialapp with reviewed identifiers only.
-- Owner must be dedicated NOLOGIN, NOSUPERUSER, NOBYPASSRLS, NOINHERIT,
-- NOCREATEROLE/NOCREATEDB/NOREPLICATION, no memberships or runtime membership.
-- Requires pgcrypto.hmac installed in locked basubasa_crypto; do not relocate it.
BEGIN;
SET LOCAL lock_timeout='3s';
DO $guard$ BEGIN
  IF current_setting('server_version_num')::int < 180000 THEN RAISE EXCEPTION 'PostgreSQL 18 required'; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='basubasa_media_review_owner' AND NOT rolcanlogin AND NOT rolsuper
                 AND NOT rolbypassrls AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolinherit AND NOT rolreplication) THEN
    RAISE EXCEPTION 'basubasa_media_review_owner must exist as a restricted NOLOGIN role';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.roleid WHERE r.rolname='basubasa_media_review_owner')
     OR EXISTS (SELECT 1 FROM pg_roles WHERE rolname='socialapp' AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION 'Unsafe role membership or runtime attributes';
  END IF;
  IF to_regprocedure('basubasa_crypto.hmac(bytea,bytea,text)') IS NULL THEN
    RAISE EXCEPTION 'pgcrypto must be installed in basubasa_crypto';
  END IF;
END $guard$;
CREATE SCHEMA basubasa_media_review_private AUTHORIZATION basubasa_media_review_owner;
REVOKE ALL ON SCHEMA basubasa_media_review_private FROM PUBLIC;
CREATE TABLE basubasa_media_review_private.key(singleton boolean PRIMARY KEY CHECK(singleton),secret bytea NOT NULL CHECK(octet_length(secret)=32));
CREATE TABLE basubasa_media_review_private.permit(
 nonce uuid PRIMARY KEY, xid bigint UNIQUE NOT NULL, pid integer NOT NULL,
 actor uuid NOT NULL, session_id uuid NOT NULL, av integer NOT NULL,
 media uuid NOT NULL, owner_id uuid NOT NULL, decision text NOT NULL CHECK(decision IN ('approve','reject','revoke')),
 deadline bigint NOT NULL, changed boolean NOT NULL DEFAULT false, audit_id uuid);
ALTER TABLE basubasa_media_review_private.key OWNER TO basubasa_media_review_owner;
ALTER TABLE basubasa_media_review_private.permit OWNER TO basubasa_media_review_owner;
REVOKE ALL ON ALL TABLES IN SCHEMA basubasa_media_review_private FROM PUBLIC,socialapp;
GRANT USAGE ON SCHEMA public,basubasa_crypto TO basubasa_media_review_owner;
GRANT EXECUTE ON FUNCTION basubasa_crypto.hmac(bytea,bytea,text) TO basubasa_media_review_owner;
GRANT SELECT(id,role,status,auth_version,email_verified_at,deactivated_at,deletion_requested_at),UPDATE(id) ON public.accounts TO basubasa_media_review_owner;
GRANT SELECT(id,account_id,revoked_at,expires_at),UPDATE(id) ON public.sessions TO basubasa_media_review_owner;
GRANT SELECT(id,owner_account_id,public_delivery_status,public_delivery_approved_at),UPDATE(id) ON public.media_assets TO basubasa_media_review_owner;
GRANT SELECT(media_id),UPDATE(media_id) ON public.media_safety_jobs TO basubasa_media_review_owner;
GRANT SELECT(id,media_id,reviewer_account_id,decision) ON public.media_delivery_reviews TO basubasa_media_review_owner;

CREATE FUNCTION public.basubasa_media_review_authorize_v1(body text, mac text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $f$
DECLARE d jsonb; k bytea; actor_id uuid; sid uuid; ver integer; mid uuid; op text; nonce_id uuid; deadline_value bigint;
 owner_id uuid; locked_owner uuid; a record; locked_count integer:=0;
BEGIN
 IF body IS NULL OR octet_length(body)>2048 OR mac IS NULL OR length(mac)<>64 OR mac !~ '^[a-f0-9]{64}$' THEN RAISE EXCEPTION 'Review authorization denied' USING ERRCODE='42501'; END IF;
 SELECT secret INTO k FROM basubasa_media_review_private.key WHERE singleton;
 IF k IS NULL OR encode(basubasa_crypto.hmac(convert_to(body,'UTF8'),k,'sha256'),'hex')<>mac THEN RAISE EXCEPTION 'Review authorization denied' USING ERRCODE='42501'; END IF;
 BEGIN
  d:=body::jsonb;
  IF jsonb_typeof(d) IS DISTINCT FROM 'array' OR jsonb_array_length(d)<>8 OR d->>0 IS DISTINCT FROM 'basubasa-media-review-v1' THEN RAISE EXCEPTION 'Invalid proof' USING ERRCODE='22023'; END IF;
  actor_id:=(d->>1)::uuid; sid:=(d->>2)::uuid; ver:=(d->>3)::integer; mid:=(d->>4)::uuid;op:=d->>5;nonce_id:=(d->>6)::uuid;deadline_value:=(d->>7)::bigint;
 EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR invalid_parameter_value THEN RAISE EXCEPTION 'Review authorization denied' USING ERRCODE='42501'; END;
 IF actor_id IS NULL OR sid IS NULL OR ver IS NULL OR ver<0 OR mid IS NULL OR nonce_id IS NULL OR op IS NULL OR op NOT IN ('approve','reject','revoke') OR deadline_value IS NULL OR deadline_value<=extract(epoch FROM clock_timestamp()) OR deadline_value>extract(epoch FROM clock_timestamp())+40 THEN RAISE EXCEPTION 'Review authorization denied' USING ERRCODE='42501'; END IF;
 SELECT m.owner_account_id INTO owner_id FROM public.media_assets m WHERE m.id=mid;
 IF NOT FOUND THEN RETURN jsonb_build_object('outcome','missing'); END IF;
 -- Discover the complete account set before locking any session/media rows.
 FOR a IN SELECT x.id FROM public.accounts x WHERE x.id IN(actor_id,owner_id) ORDER BY x.id FOR SHARE LOOP locked_count:=locked_count+1; END LOOP;
 IF locked_count<>(CASE WHEN actor_id=owner_id THEN 1 ELSE 2 END) THEN RAISE EXCEPTION 'Review authorization denied' USING ERRCODE='42501'; END IF;
 PERFORM 1 FROM public.accounts x WHERE x.id=actor_id AND x.role IN ('admin','moderator') AND x.status='active' AND x.auth_version=ver AND x.email_verified_at IS NOT NULL AND x.deactivated_at IS NULL AND x.deletion_requested_at IS NULL;
 IF NOT FOUND THEN RAISE EXCEPTION 'Review authorization denied' USING ERRCODE='42501'; END IF;
 PERFORM 1 FROM public.sessions s WHERE s.id=sid AND s.account_id=actor_id AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() FOR SHARE;
 IF NOT FOUND THEN RAISE EXCEPTION 'Review authorization denied' USING ERRCODE='42501'; END IF;
 SELECT m.owner_account_id INTO locked_owner FROM public.media_assets m WHERE m.id=mid FOR UPDATE;
 IF NOT FOUND OR locked_owner IS DISTINCT FROM owner_id THEN RAISE EXCEPTION 'Review ownership changed' USING ERRCODE='40001'; END IF;
 -- Hold scanner rows before the route reads their evidence. Runtime gets no scan UPDATE privilege.
 PERFORM j.media_id FROM public.media_safety_jobs j WHERE j.media_id=mid FOR SHARE;
 IF deadline_value<=extract(epoch FROM clock_timestamp()) THEN RAISE EXCEPTION 'Review authorization expired' USING ERRCODE='42501'; END IF;
 INSERT INTO basubasa_media_review_private.permit(nonce,xid,pid,actor,session_id,av,media,owner_id,decision,deadline)
 VALUES(nonce_id,txid_current(),pg_backend_pid(),actor_id,sid,ver,mid,owner_id,op,deadline_value);
 RETURN jsonb_build_object('outcome','ok','ownerAccountId',owner_id);
END $f$;

CREATE FUNCTION public.basubasa_media_review_live_v1() RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $f$
 SELECT EXISTS(SELECT 1 FROM basubasa_media_review_private.permit p
 JOIN public.sessions s ON s.id=p.session_id AND s.account_id=p.actor
 JOIN public.accounts a ON a.id=p.actor
 WHERE p.xid=txid_current() AND p.pid=pg_backend_pid() AND p.deadline>extract(epoch FROM clock_timestamp())
 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND a.auth_version=p.av
 AND a.status='active' AND a.role IN ('admin','moderator') AND a.email_verified_at IS NOT NULL
 AND a.deactivated_at IS NULL AND a.deletion_requested_at IS NULL)
$f$;

CREATE FUNCTION basubasa_media_review_private.guard_write() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $f$
DECLARE p basubasa_media_review_private.permit; expected text;
BEGIN
 -- This trigger is shared by media_assets UPDATE and audit INSERT.
 -- The AFTER trigger sees final OLD/NEW row values, including changes made
 -- by any BEFORE UPDATE trigger. Ordinary updates must
 -- proceed unchanged without requiring a moderator review permit. Checking
 -- the actual OLD/NEW values also covers protected fields modified by a
 -- earlier BEFORE trigger even when the original UPDATE omitted those fields.
 -- Branch by trigger table BEFORE touching any table-specific NEW/OLD columns.
 -- media_delivery_reviews has no public_delivery_status or approval timestamp.
 IF TG_TABLE_NAME='media_assets' THEN
  IF NEW.public_delivery_status IS NOT DISTINCT FROM OLD.public_delivery_status
     AND NEW.public_delivery_approved_at IS NOT DISTINCT FROM OLD.public_delivery_approved_at
  THEN
   RETURN NEW;
  END IF;
 ELSIF TG_TABLE_NAME <> 'media_delivery_reviews' THEN
  RAISE EXCEPTION 'Unexpected review trigger target' USING ERRCODE='42501';
 END IF;
 SELECT * INTO p FROM basubasa_media_review_private.permit WHERE xid=txid_current() AND pid=pg_backend_pid();
 IF NOT FOUND OR NOT public.basubasa_media_review_live_v1() THEN RAISE EXCEPTION 'Review permit required' USING ERRCODE='42501'; END IF;
 expected:=CASE p.decision WHEN 'approve' THEN 'approved' WHEN 'reject' THEN 'rejected' ELSE 'revoked' END;
 IF TG_TABLE_NAME='media_assets' THEN
  IF p.changed OR NEW.id<>p.media OR NEW.owner_account_id<>p.owner_id OR
   NEW.public_delivery_status IS DISTINCT FROM expected OR
   (p.decision IN ('approve','reject') AND OLD.public_delivery_status IS DISTINCT FROM 'pending') OR
   (p.decision='revoke' AND OLD.public_delivery_status IS DISTINCT FROM 'approved') OR
   ((NEW.public_delivery_approved_at IS NOT NULL) IS DISTINCT FROM (p.decision='approve'))
   THEN RAISE EXCEPTION 'Review transition denied' USING ERRCODE='42501'; END IF;
  UPDATE basubasa_media_review_private.permit SET changed=true WHERE nonce=p.nonce;
 ELSE
  IF NOT p.changed OR p.audit_id IS NOT NULL OR NEW.media_id<>p.media OR NEW.reviewer_account_id<>p.actor OR NEW.decision<>p.decision THEN RAISE EXCEPTION 'Review audit denied' USING ERRCODE='42501'; END IF;
  UPDATE basubasa_media_review_private.permit SET audit_id=NEW.id WHERE nonce=p.nonce;
 END IF;
 RETURN NEW;
END $f$;
CREATE FUNCTION basubasa_media_review_private.check_commit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $f$
DECLARE p basubasa_media_review_private.permit;
BEGIN
 SELECT * INTO p FROM basubasa_media_review_private.permit WHERE nonce=NEW.nonce;
 IF NOT p.changed OR p.audit_id IS NULL OR NOT EXISTS(SELECT 1 FROM public.media_delivery_reviews r WHERE r.id=p.audit_id AND r.media_id=p.media AND r.reviewer_account_id=p.actor AND r.decision=p.decision) THEN RAISE EXCEPTION 'Review audit required' USING ERRCODE='23514'; END IF;
 RETURN NULL;
END $f$;
ALTER FUNCTION public.basubasa_media_review_authorize_v1(text,text) OWNER TO basubasa_media_review_owner;
ALTER FUNCTION public.basubasa_media_review_live_v1() OWNER TO basubasa_media_review_owner;
ALTER FUNCTION basubasa_media_review_private.guard_write() OWNER TO basubasa_media_review_owner;
ALTER FUNCTION basubasa_media_review_private.check_commit() OWNER TO basubasa_media_review_owner;
REVOKE ALL ON FUNCTION public.basubasa_media_review_authorize_v1(text,text),public.basubasa_media_review_live_v1(),basubasa_media_review_private.guard_write(),basubasa_media_review_private.check_commit() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.basubasa_media_review_authorize_v1(text,text),public.basubasa_media_review_live_v1() TO socialapp;
CREATE TRIGGER media_review_write_guard AFTER UPDATE ON public.media_assets FOR EACH ROW EXECUTE FUNCTION basubasa_media_review_private.guard_write();
CREATE TRIGGER media_review_audit_guard BEFORE INSERT ON public.media_delivery_reviews FOR EACH ROW EXECUTE FUNCTION basubasa_media_review_private.guard_write();
CREATE CONSTRAINT TRIGGER media_review_atomic_audit AFTER INSERT ON basubasa_media_review_private.permit DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION basubasa_media_review_private.check_commit();
-- Runtime must not own tables/functions, have owner membership, BYPASSRLS,
-- trigger-disabling or writable private/crypto schemas. Provision key separately.
COMMIT;
