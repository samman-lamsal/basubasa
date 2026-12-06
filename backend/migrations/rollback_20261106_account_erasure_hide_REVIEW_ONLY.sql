-- Rollback for 20261106_account_erasure_hide_REVIEW_ONLY.sql (REVIEW ONLY).
-- Refuses while any tombstone or erasure-hidden row exists: removing the columns would either
-- destroy other users' retained comments or make hidden content indistinguishable from
-- ordinary deletions. Erasure workers must be stopped first (accountDeletionSafe falls back to
-- deferring cross-account cascades when the function is absent).
BEGIN;
LOCK TABLE public.posts, public.reels, public.comments, public.reel_comments IN SHARE ROW EXCLUSIVE MODE;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.posts WHERE erased_at IS NOT NULL)
     OR EXISTS (SELECT 1 FROM public.reels WHERE erased_at IS NOT NULL)
     OR EXISTS (SELECT 1 FROM public.comments WHERE erased_at IS NOT NULL OR erasure_hidden_at IS NOT NULL)
     OR EXISTS (SELECT 1 FROM public.reel_comments WHERE erased_at IS NOT NULL OR erasure_hidden_at IS NOT NULL) THEN
    RAISE EXCEPTION 'Erasure tombstones or hidden comments exist; rollback would destroy retained content' USING ERRCODE='P0001';
  END IF;
END $$;
REVOKE EXECUTE ON FUNCTION public.basubasa_account_erasure_hide_v1(uuid) FROM basubasa_erasure_worker;
REVOKE EXECUTE ON FUNCTION public.basubasa_erasure_prune_tombstones_v1(integer) FROM basubasa_erasure_worker;
DROP FUNCTION public.basubasa_account_erasure_hide_v1(uuid);
DROP FUNCTION public.basubasa_erasure_prune_tombstones_v1(integer);
DROP TRIGGER IF EXISTS basubasa_erasure_parent_live_v1 ON public.comments;
DROP TRIGGER IF EXISTS basubasa_erasure_parent_live_v1 ON public.reel_comments;
DROP TRIGGER IF EXISTS basubasa_erasure_parent_live_v1 ON public.reactions;
DROP TRIGGER IF EXISTS basubasa_erasure_parent_live_v1 ON public.saved_posts;
DROP TRIGGER IF EXISTS basubasa_erasure_parent_live_v1 ON public.reel_reactions;
DROP TRIGGER IF EXISTS basubasa_erasure_parent_live_v1 ON public.saved_reels;
DROP TRIGGER IF EXISTS basubasa_erasure_parent_live_v1 ON public.notifications;
DROP FUNCTION public.basubasa_erasure_parent_live_v1();
DROP TRIGGER IF EXISTS basubasa_erasure_row_guard_v1 ON public.posts;
DROP TRIGGER IF EXISTS basubasa_erasure_row_guard_v1 ON public.reels;
DROP TRIGGER IF EXISTS basubasa_erasure_row_guard_v1 ON public.comments;
DROP TRIGGER IF EXISTS basubasa_erasure_row_guard_v1 ON public.reel_comments;
DROP FUNCTION public.basubasa_erasure_row_guard_v1();
DROP POLICY IF EXISTS basubasa_erasure_owner_accounts_read ON public.accounts;
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['posts','reels','comments','reel_comments','notifications','reactions','saved_posts',
                           'reel_reactions','saved_reels','anonymous_aliases'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS basubasa_erasure_owner_rw ON public.%I', t);
  END LOOP;
END $$;

ALTER TABLE public.posts DROP CONSTRAINT basubasa_posts_erasure_shape_v1;
ALTER TABLE public.reels DROP CONSTRAINT basubasa_reels_erasure_shape_v1;
ALTER TABLE public.comments DROP CONSTRAINT basubasa_comments_erasure_shape_v1;
ALTER TABLE public.reel_comments DROP CONSTRAINT basubasa_reel_comments_erasure_shape_v1;
ALTER TABLE public.comments DROP CONSTRAINT comments_content_check;
ALTER TABLE public.comments ADD CONSTRAINT comments_content_check CHECK (((char_length(content) >= 1) AND (char_length(content) <= 3000)));
ALTER TABLE public.reel_comments DROP CONSTRAINT reel_comments_body_check;
ALTER TABLE public.reel_comments ADD CONSTRAINT reel_comments_body_check CHECK ((((content IS NOT NULL) AND ((char_length(btrim(content)) >= 1) AND (char_length(btrim(content)) <= 3000)) AND (gif_provider IS NULL) AND (gif_provider_id IS NULL) AND (gif_url IS NULL) AND (gif_preview_url IS NULL)) OR ((content IS NULL) AND ((gif_provider)::text = 'klipy'::text) AND (gif_provider_id IS NOT NULL) AND ((char_length(btrim((gif_provider_id)::text)) >= 1) AND (char_length(btrim((gif_provider_id)::text)) <= 255)) AND (gif_url IS NOT NULL) AND ((char_length(btrim(gif_url)) >= 1) AND (char_length(btrim(gif_url)) <= 2048)) AND ((gif_preview_url IS NULL) OR ((char_length(btrim(gif_preview_url)) >= 1) AND (char_length(btrim(gif_preview_url)) <= 2048))))));
ALTER TABLE public.posts ALTER COLUMN account_id SET NOT NULL;
ALTER TABLE public.comments ALTER COLUMN account_id SET NOT NULL;
ALTER TABLE public.reel_comments ALTER COLUMN account_id SET NOT NULL;
ALTER TABLE public.reels ALTER COLUMN account_id SET NOT NULL;
ALTER TABLE public.reels ALTER COLUMN video_media_id SET NOT NULL;
ALTER TABLE public.reels ALTER COLUMN thumbnail_media_id SET NOT NULL;
ALTER TABLE public.posts DROP COLUMN erased_at;
ALTER TABLE public.reels DROP COLUMN erased_at;
ALTER TABLE public.comments DROP COLUMN erased_at, DROP COLUMN erasure_hidden_at;
ALTER TABLE public.reel_comments DROP COLUMN erased_at, DROP COLUMN erasure_hidden_at;

-- Restore the 20261102 identity writer functions byte-for-byte in behavior (no erasure clause).
DO $outer$ BEGIN
  IF to_regprocedure('public.basubasa_identity_post_write_v2()') IS NOT NULL THEN
    EXECUTE $q$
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
$fn$ $q$;
  END IF;
  IF to_regprocedure('public.basubasa_identity_comment_write_v2()') IS NOT NULL THEN
    EXECUTE $q$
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
$fn$ $q$;
  END IF;
  IF to_regprocedure('public.basubasa_identity_reel_comment_write_v2()') IS NOT NULL THEN
    EXECUTE $q$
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
$fn$ $q$;
  END IF;
END $outer$;
-- Owner/worker roles are left for a separately reviewed role cleanup (they own nothing now).
REVOKE ALL ON public.posts, public.reels, public.comments, public.reel_comments, public.notifications,
  public.reactions, public.saved_posts, public.reel_reactions, public.saved_reels FROM basubasa_erasure_owner;
REVOKE SELECT(id,status,deletion_requested_at) ON public.accounts FROM basubasa_erasure_owner;
REVOKE SELECT(id,account_id) ON public.anonymous_aliases FROM basubasa_erasure_owner;
COMMIT;
