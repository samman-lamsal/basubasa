-- Basubasa identity writer/reader completion candidate.
--
-- This file is deliberately disposable-lab-only.  It is not a production
-- migration and it does not classify or backfill historical rows.  The local
-- acceptance installer must provision the four NOLOGIN owners and the
-- socialapp runtime role before applying it.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DO $guard$
BEGIN
  IF current_database() <> 'basubasa_completion_lab'
     OR inet_server_addr() IS NOT NULL
     OR current_setting('server_version_num')::int NOT BETWEEN 180000 AND 189999
  THEN RAISE EXCEPTION 'Disposable private PostgreSQL 18 lab required'; END IF;
  IF to_regrole('basubasa_identity_owner') IS NULL
     OR to_regrole('basubasa_comment_owner') IS NULL
     OR to_regrole('basubasa_read_owner') IS NULL
     OR to_regrole('basubasa_story_lifecycle_owner') IS NULL
     OR to_regrole('socialapp') IS NULL
  THEN RAISE EXCEPTION 'Reviewed least-privilege roles are required'; END IF;
END;
$guard$;

ALTER TABLE public.posts ADD COLUMN IF NOT EXISTS posting_mode varchar(10);
ALTER TABLE public.comments ADD COLUMN IF NOT EXISTS author_mode varchar(10);
ALTER TABLE public.reel_comments ADD COLUMN IF NOT EXISTS author_mode varchar(10);
ALTER TABLE public.notifications ADD COLUMN IF NOT EXISTS actor_mode varchar(10);

DO $constraints$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='basubasa_posts_mode_v2') THEN
    ALTER TABLE public.posts ADD CONSTRAINT basubasa_posts_mode_v2
      CHECK (posting_mode IN ('normal','anonymous')) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='basubasa_comments_mode_v2') THEN
    ALTER TABLE public.comments ADD CONSTRAINT basubasa_comments_mode_v2
      CHECK (author_mode IN ('normal','anonymous')) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='basubasa_reel_comments_mode_v2') THEN
    ALTER TABLE public.reel_comments ADD CONSTRAINT basubasa_reel_comments_mode_v2
      CHECK (author_mode IN ('normal','anonymous')) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='basubasa_notifications_mode_v2') THEN
    ALTER TABLE public.notifications ADD CONSTRAINT basubasa_notifications_mode_v2
      CHECK (actor_mode IN ('normal','anonymous')) NOT VALID;
  END IF;
END;
$constraints$;

-- Deferred validation runs as the dedicated trigger owner.  Keep its read
-- surface limited to the identity columns needed to validate ownership,
-- alias context, and notification source consistency.
GRANT USAGE ON SCHEMA public TO basubasa_identity_owner;
GRANT SELECT(id,account_id,posting_mode,anonymous_alias_id) ON public.posts TO basubasa_identity_owner;
GRANT SELECT(id,post_id,account_id,anonymous_alias_id,author_mode) ON public.comments TO basubasa_identity_owner;
GRANT SELECT(id,reel_id,account_id,anonymous_alias_id,author_mode) ON public.reel_comments TO basubasa_identity_owner;
GRANT SELECT(id,actor_account_id,actor_anonymous_alias_id,actor_mode,post_id,comment_id,reel_id,reel_comment_id,type) ON public.notifications TO basubasa_identity_owner;
GRANT SELECT(id,account_type) ON public.accounts TO basubasa_identity_owner;
GRANT SELECT(account_id) ON public.normal_profiles TO basubasa_identity_owner;
GRANT SELECT(id,account_id,context_id,public_alias) ON public.anonymous_aliases TO basubasa_identity_owner;

-- Every new row is classified.  Existing NULL rows remain untouched and are
-- intentionally quarantined by the application readers until reviewed.
CREATE OR REPLACE FUNCTION public.basubasa_identity_post_write_v2()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public AS $fn$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.posting_mode IS NULL THEN RAISE EXCEPTION 'Explicit post identity required' USING ERRCODE='23514'; END IF;
  ELSE
    IF ROW(NEW.id,NEW.account_id,NEW.posting_mode,NEW.created_at,NEW.expires_at)
       IS DISTINCT FROM ROW(OLD.id,OLD.account_id,OLD.posting_mode,OLD.created_at,OLD.expires_at)
    THEN RAISE EXCEPTION 'Post identity and lifetime are immutable' USING ERRCODE='23514'; END IF;
    IF OLD.posting_mode IS NOT NULL AND NEW.anonymous_alias_id IS DISTINCT FROM OLD.anonymous_alias_id
    THEN RAISE EXCEPTION 'Classified post identity alias cannot change' USING ERRCODE='23514'; END IF;
    IF OLD.posting_mode IS NULL AND OLD.anonymous_alias_id IS NULL AND NEW.anonymous_alias_id IS NOT NULL
    THEN RAISE EXCEPTION 'Historical post identity cannot be inferred by a runtime writer' USING ERRCODE='23514'; END IF;
  END IF;
  RETURN NEW;
END;
$fn$;

CREATE OR REPLACE FUNCTION public.basubasa_identity_comment_write_v2()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public AS $fn$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.author_mode IS NULL THEN RAISE EXCEPTION 'Explicit comment identity required' USING ERRCODE='23514'; END IF;
  ELSE
    IF ROW(NEW.id,NEW.post_id,NEW.account_id,NEW.parent_comment_id,NEW.author_mode,NEW.created_at)
       IS DISTINCT FROM ROW(OLD.id,OLD.post_id,OLD.account_id,OLD.parent_comment_id,OLD.author_mode,OLD.created_at)
    THEN RAISE EXCEPTION 'Comment identity and context are immutable' USING ERRCODE='23514'; END IF;
    IF OLD.author_mode IS NOT NULL AND NEW.anonymous_alias_id IS DISTINCT FROM OLD.anonymous_alias_id
    THEN RAISE EXCEPTION 'Classified comment identity alias cannot change' USING ERRCODE='23514'; END IF;
    IF OLD.author_mode IS NULL AND OLD.anonymous_alias_id IS NULL AND NEW.anonymous_alias_id IS NOT NULL
    THEN RAISE EXCEPTION 'Historical comment identity cannot be inferred by a runtime writer' USING ERRCODE='23514'; END IF;
  END IF;
  RETURN NEW;
END;
$fn$;

CREATE OR REPLACE FUNCTION public.basubasa_identity_reel_comment_write_v2()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public AS $fn$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.author_mode IS NULL THEN RAISE EXCEPTION 'Explicit Reel comment identity required' USING ERRCODE='23514'; END IF;
  ELSE
    IF ROW(NEW.id,NEW.reel_id,NEW.account_id,NEW.parent_comment_id,NEW.author_mode,NEW.created_at)
       IS DISTINCT FROM ROW(OLD.id,OLD.reel_id,OLD.account_id,OLD.parent_comment_id,OLD.author_mode,OLD.created_at)
    THEN RAISE EXCEPTION 'Reel comment identity and context are immutable' USING ERRCODE='23514'; END IF;
    IF OLD.author_mode IS NOT NULL AND NEW.anonymous_alias_id IS DISTINCT FROM OLD.anonymous_alias_id
    THEN RAISE EXCEPTION 'Classified Reel comment identity alias cannot change' USING ERRCODE='23514'; END IF;
    IF OLD.author_mode IS NULL AND OLD.anonymous_alias_id IS NULL AND NEW.anonymous_alias_id IS NOT NULL
    THEN RAISE EXCEPTION 'Historical Reel comment identity cannot be inferred by a runtime writer' USING ERRCODE='23514'; END IF;
  END IF;
  RETURN NEW;
END;
$fn$;

CREATE OR REPLACE FUNCTION public.basubasa_identity_notification_write_v2()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public AS $fn$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.actor_account_id IS NOT NULL AND NEW.actor_mode IS NULL
    THEN RAISE EXCEPTION 'Authored notification requires actor_mode' USING ERRCODE='23514'; END IF;
  ELSE
    IF ROW(NEW.id,NEW.recipient_account_id,NEW.actor_account_id,NEW.actor_anonymous_alias_id,
           NEW.actor_mode,NEW.type,NEW.post_id,NEW.comment_id,NEW.reel_id,NEW.reel_comment_id,NEW.created_at)
       IS DISTINCT FROM ROW(OLD.id,OLD.recipient_account_id,OLD.actor_account_id,OLD.actor_anonymous_alias_id,
           OLD.actor_mode,OLD.type,OLD.post_id,OLD.comment_id,OLD.reel_id,OLD.reel_comment_id,OLD.created_at)
    THEN RAISE EXCEPTION 'Notification identity and source are immutable' USING ERRCODE='23514'; END IF;
  END IF;
  RETURN NEW;
END;
$fn$;

CREATE OR REPLACE FUNCTION public.basubasa_identity_post_deferred_v2()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public AS $fn$
DECLARE p record;
BEGIN
  SELECT id,account_id,posting_mode,anonymous_alias_id INTO p FROM public.posts WHERE id=NEW.id;
  IF NOT FOUND OR p.posting_mode IS NULL THEN RETURN NULL; END IF;
  IF p.posting_mode='normal' THEN
    IF p.anonymous_alias_id IS NOT NULL OR NOT EXISTS(
      SELECT 1 FROM public.accounts a JOIN public.normal_profiles np ON np.account_id=a.id
       WHERE a.id=p.account_id AND a.account_type='normal')
    THEN RAISE EXCEPTION 'Normal post identity is invalid' USING ERRCODE='23514'; END IF;
  ELSIF p.posting_mode='anonymous' THEN
    IF NOT EXISTS(SELECT 1 FROM public.anonymous_aliases aa
      WHERE aa.id=p.anonymous_alias_id AND aa.account_id=p.account_id AND aa.context_id=p.id
        AND length(aa.public_alias)=13 AND aa.public_alias ~ '^anon_[0-9a-f]{8}$')
    THEN RAISE EXCEPTION 'Anonymous post alias ownership/context is invalid' USING ERRCODE='23514'; END IF;
  ELSE RAISE EXCEPTION 'Invalid post identity' USING ERRCODE='23514'; END IF;
  RETURN NULL;
END;
$fn$;

CREATE OR REPLACE FUNCTION public.basubasa_identity_comment_deferred_v2()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public AS $fn$
DECLARE c record;
BEGIN
  SELECT id,post_id,account_id,anonymous_alias_id,author_mode INTO c FROM public.comments WHERE id=NEW.id;
  IF NOT FOUND OR c.author_mode IS NULL THEN RETURN NULL; END IF;
  IF c.author_mode='normal' THEN
    IF c.anonymous_alias_id IS NOT NULL OR NOT EXISTS(
      SELECT 1 FROM public.accounts a JOIN public.normal_profiles np ON np.account_id=a.id
       WHERE a.id=c.account_id AND a.account_type='normal')
    THEN RAISE EXCEPTION 'Normal comment identity is invalid' USING ERRCODE='23514'; END IF;
  ELSIF c.author_mode='anonymous' THEN
    IF NOT EXISTS(SELECT 1 FROM public.anonymous_aliases aa
      WHERE aa.id=c.anonymous_alias_id AND aa.account_id=c.account_id AND aa.context_id=c.post_id
        AND length(aa.public_alias)=13 AND aa.public_alias ~ '^anon_[0-9a-f]{8}$')
    THEN RAISE EXCEPTION 'Anonymous comment alias ownership/context is invalid' USING ERRCODE='23514'; END IF;
  ELSE RAISE EXCEPTION 'Invalid comment identity' USING ERRCODE='23514'; END IF;
  RETURN NULL;
END;
$fn$;

CREATE OR REPLACE FUNCTION public.basubasa_identity_reel_comment_deferred_v2()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public AS $fn$
DECLARE c record;
BEGIN
  SELECT id,reel_id,account_id,anonymous_alias_id,author_mode INTO c FROM public.reel_comments WHERE id=NEW.id;
  IF NOT FOUND OR c.author_mode IS NULL THEN RETURN NULL; END IF;
  IF c.author_mode='normal' THEN
    IF c.anonymous_alias_id IS NOT NULL OR NOT EXISTS(
      SELECT 1 FROM public.accounts a JOIN public.normal_profiles np ON np.account_id=a.id
       WHERE a.id=c.account_id AND a.account_type='normal')
    THEN RAISE EXCEPTION 'Normal Reel comment identity is invalid' USING ERRCODE='23514'; END IF;
  ELSIF c.author_mode='anonymous' THEN
    IF NOT EXISTS(SELECT 1 FROM public.anonymous_aliases aa
      WHERE aa.id=c.anonymous_alias_id AND aa.account_id=c.account_id AND aa.context_id=c.reel_id
        AND length(aa.public_alias)=13 AND aa.public_alias ~ '^anon_[0-9a-f]{8}$')
    THEN RAISE EXCEPTION 'Anonymous Reel comment alias ownership/context is invalid' USING ERRCODE='23514'; END IF;
  ELSE RAISE EXCEPTION 'Invalid Reel comment identity' USING ERRCODE='23514'; END IF;
  RETURN NULL;
END;
$fn$;

CREATE OR REPLACE FUNCTION public.basubasa_identity_notification_deferred_v2()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public AS $fn$
DECLARE n record;
BEGIN
  SELECT id,actor_account_id,actor_anonymous_alias_id,actor_mode,post_id,comment_id,reel_id,reel_comment_id,type
    INTO n FROM public.notifications WHERE id=NEW.id;
  IF NOT FOUND OR n.actor_mode IS NULL THEN RETURN NULL; END IF;
  IF n.actor_mode='normal' THEN
    IF n.actor_account_id IS NULL OR n.actor_anonymous_alias_id IS NOT NULL OR NOT EXISTS(
      SELECT 1 FROM public.accounts a JOIN public.normal_profiles np ON np.account_id=a.id
       WHERE a.id=n.actor_account_id AND a.account_type='normal')
    THEN RAISE EXCEPTION 'Normal notification actor identity is invalid' USING ERRCODE='23514'; END IF;
  ELSIF n.actor_mode='anonymous' THEN
    IF n.actor_account_id IS NULL OR n.actor_anonymous_alias_id IS NULL
       OR (n.post_id IS NULL AND n.reel_id IS NULL) OR (n.post_id IS NOT NULL AND n.reel_id IS NOT NULL)
       OR NOT EXISTS(SELECT 1 FROM public.anonymous_aliases aa
          WHERE aa.id=n.actor_anonymous_alias_id AND aa.account_id=n.actor_account_id
            AND aa.context_id=coalesce(n.post_id,n.reel_id)
            AND length(aa.public_alias)=13 AND aa.public_alias ~ '^anon_[0-9a-f]{8}$')
    THEN RAISE EXCEPTION 'Anonymous notification actor identity is invalid' USING ERRCODE='23514'; END IF;
  ELSE RAISE EXCEPTION 'Invalid notification identity' USING ERRCODE='23514'; END IF;
  IF n.comment_id IS NOT NULL AND n.type IN ('comment','reply') AND n.post_id IS NOT NULL
     AND NOT EXISTS(SELECT 1 FROM public.comments c WHERE c.id=n.comment_id AND c.post_id=n.post_id
       AND c.account_id=n.actor_account_id AND c.author_mode=n.actor_mode
       AND c.anonymous_alias_id IS NOT DISTINCT FROM n.actor_anonymous_alias_id)
  THEN RAISE EXCEPTION 'Comment notification source identity is invalid' USING ERRCODE='23514'; END IF;
  IF n.reel_comment_id IS NOT NULL AND n.type IN ('comment','reply') AND n.reel_id IS NOT NULL
     AND NOT EXISTS(SELECT 1 FROM public.reel_comments c WHERE c.id=n.reel_comment_id AND c.reel_id=n.reel_id
       AND c.account_id=n.actor_account_id AND c.author_mode=n.actor_mode
       AND c.anonymous_alias_id IS NOT DISTINCT FROM n.actor_anonymous_alias_id)
  THEN RAISE EXCEPTION 'Reel comment notification source identity is invalid' USING ERRCODE='23514'; END IF;
  RETURN NULL;
END;
$fn$;

DROP TRIGGER IF EXISTS basubasa_identity_post_write_v2 ON public.posts;
CREATE TRIGGER basubasa_identity_post_write_v2 BEFORE INSERT OR UPDATE ON public.posts
FOR EACH ROW EXECUTE FUNCTION public.basubasa_identity_post_write_v2();
DROP TRIGGER IF EXISTS basubasa_identity_comment_write_v2 ON public.comments;
CREATE TRIGGER basubasa_identity_comment_write_v2 BEFORE INSERT OR UPDATE ON public.comments
FOR EACH ROW EXECUTE FUNCTION public.basubasa_identity_comment_write_v2();
DROP TRIGGER IF EXISTS basubasa_identity_reel_comment_write_v2 ON public.reel_comments;
CREATE TRIGGER basubasa_identity_reel_comment_write_v2 BEFORE INSERT OR UPDATE ON public.reel_comments
FOR EACH ROW EXECUTE FUNCTION public.basubasa_identity_reel_comment_write_v2();
DROP TRIGGER IF EXISTS basubasa_identity_notification_write_v2 ON public.notifications;
CREATE TRIGGER basubasa_identity_notification_write_v2 BEFORE INSERT OR UPDATE ON public.notifications
FOR EACH ROW EXECUTE FUNCTION public.basubasa_identity_notification_write_v2();

DROP TRIGGER IF EXISTS basubasa_identity_post_deferred_v2 ON public.posts;
CREATE CONSTRAINT TRIGGER basubasa_identity_post_deferred_v2 AFTER INSERT OR UPDATE OF account_id,posting_mode,anonymous_alias_id ON public.posts
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.basubasa_identity_post_deferred_v2();
DROP TRIGGER IF EXISTS basubasa_identity_comment_deferred_v2 ON public.comments;
CREATE CONSTRAINT TRIGGER basubasa_identity_comment_deferred_v2 AFTER INSERT OR UPDATE OF account_id,author_mode,anonymous_alias_id ON public.comments
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.basubasa_identity_comment_deferred_v2();
DROP TRIGGER IF EXISTS basubasa_identity_reel_comment_deferred_v2 ON public.reel_comments;
CREATE CONSTRAINT TRIGGER basubasa_identity_reel_comment_deferred_v2 AFTER INSERT OR UPDATE OF account_id,author_mode,anonymous_alias_id ON public.reel_comments
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.basubasa_identity_reel_comment_deferred_v2();
DROP TRIGGER IF EXISTS basubasa_identity_notification_deferred_v2 ON public.notifications;
CREATE CONSTRAINT TRIGGER basubasa_identity_notification_deferred_v2 AFTER INSERT OR UPDATE OF actor_account_id,actor_mode,actor_anonymous_alias_id,post_id,comment_id,reel_id,reel_comment_id ON public.notifications
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.basubasa_identity_notification_deferred_v2();

-- Runtime identity writers need only their explicit mode columns in addition
-- to their already-reviewed base table privileges. Historical classification
-- and trigger/function ownership remain outside the runtime role.
GRANT INSERT(posting_mode) ON public.posts TO socialapp;
GRANT INSERT(author_mode) ON public.comments, public.reel_comments TO socialapp;
GRANT INSERT(actor_mode) ON public.notifications TO socialapp;

ALTER FUNCTION public.basubasa_identity_post_write_v2() OWNER TO basubasa_identity_owner;
ALTER FUNCTION public.basubasa_identity_comment_write_v2() OWNER TO basubasa_identity_owner;
ALTER FUNCTION public.basubasa_identity_reel_comment_write_v2() OWNER TO basubasa_identity_owner;
ALTER FUNCTION public.basubasa_identity_notification_write_v2() OWNER TO basubasa_identity_owner;
ALTER FUNCTION public.basubasa_identity_post_deferred_v2() OWNER TO basubasa_identity_owner;
ALTER FUNCTION public.basubasa_identity_comment_deferred_v2() OWNER TO basubasa_identity_owner;
ALTER FUNCTION public.basubasa_identity_reel_comment_deferred_v2() OWNER TO basubasa_identity_owner;
ALTER FUNCTION public.basubasa_identity_notification_deferred_v2() OWNER TO basubasa_identity_owner;
REVOKE ALL ON FUNCTION public.basubasa_identity_post_write_v2(),public.basubasa_identity_comment_write_v2(),
  public.basubasa_identity_reel_comment_write_v2(),public.basubasa_identity_notification_write_v2(),
  public.basubasa_identity_post_deferred_v2(),public.basubasa_identity_comment_deferred_v2(),
  public.basubasa_identity_reel_comment_deferred_v2(),public.basubasa_identity_notification_deferred_v2() FROM PUBLIC;

COMMIT;
