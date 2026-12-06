-- 20261106 ACCOUNT ERASURE: HIDE CROSS-ACCOUNT REPLIES (REVIEW ONLY; owner decision 2026-11-05).
--
-- When an account is erased, other users' comments under that account's Posts, Reels or
-- comments are HIDDEN (retained, still owned by their authors) instead of being hard-deleted
-- by the ON DELETE CASCADE edges. The erased account's parents that other users' content
-- depends on become identity-free TOMBSTONES:
--   account_id/alias/mode/content/media = NULL/'' and deleted_at + erased_at set.
-- Everything else of the erased account is deleted exactly as before. Derived rows on
-- tombstoned parents (reactions, saves, notifications) and every notification naming the
-- erased account or its aliases as actor are deleted. Legal/moderation retention blockers in
-- accountDeletionSafe.js are unchanged (reports, copyright, audio rights, child safety,
-- moderator audit, media cleanup holds) and still defer erasure.
--
-- Authorization model:
--   * basubasa_erasure_owner (NOLOGIN) owns the definer functions and is the ONLY role with
--     UPDATE on the erasure marker and identity columns used for tombstoning.
--   * basubasa_erasure_worker (NOLOGIN) may only EXECUTE the two functions; the deployment
--     grants it to the dedicated erasure worker login (never to the web runtime).
--   * CHECK constraints pin the exact tombstone/hidden shapes; a guard trigger makes
--     tombstones immutable, forbids un-hiding, and forbids any other role setting markers.
--   * A definer insert guard refuses new comments, replies, reactions, saves and
--     notifications that reference an erased or hidden parent (FOR KEY SHARE waits for an
--     in-flight erasure and then sees the committed tombstone).
-- Install after: the base schema and, when present, 20261102_identity_writer_reader_completion.
BEGIN;
DO $$ BEGIN
  IF to_regclass('public.posts') IS NULL OR to_regclass('public.comments') IS NULL OR to_regclass('public.reels') IS NULL
     OR to_regclass('public.reel_comments') IS NULL OR to_regclass('public.notifications') IS NULL
     OR to_regclass('public.anonymous_aliases') IS NULL THEN
    RAISE EXCEPTION 'Base content schema missing' USING ERRCODE='55000';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN ('basubasa_erasure_owner','basubasa_erasure_worker')
             AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb)) THEN
    RAISE EXCEPTION 'Erasure roles must be restricted NOLOGIN roles' USING ERRCODE='55000';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='basubasa_erasure_owner') THEN
    CREATE ROLE basubasa_erasure_owner NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='basubasa_erasure_worker') THEN
    CREATE ROLE basubasa_erasure_worker NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END $$;

-- ---------------------------------------------------------------- schema
ALTER TABLE public.posts ADD COLUMN IF NOT EXISTS erased_at timestamptz;
ALTER TABLE public.reels ADD COLUMN IF NOT EXISTS erased_at timestamptz;
ALTER TABLE public.comments ADD COLUMN IF NOT EXISTS erased_at timestamptz;
ALTER TABLE public.comments ADD COLUMN IF NOT EXISTS erasure_hidden_at timestamptz;
ALTER TABLE public.reel_comments ADD COLUMN IF NOT EXISTS erased_at timestamptz;
ALTER TABLE public.reel_comments ADD COLUMN IF NOT EXISTS erasure_hidden_at timestamptz;

ALTER TABLE public.posts ALTER COLUMN account_id DROP NOT NULL;
ALTER TABLE public.comments ALTER COLUMN account_id DROP NOT NULL;
ALTER TABLE public.reel_comments ALTER COLUMN account_id DROP NOT NULL;
ALTER TABLE public.reels ALTER COLUMN account_id DROP NOT NULL;
ALTER TABLE public.reels ALTER COLUMN video_media_id DROP NOT NULL;
ALTER TABLE public.reels ALTER COLUMN thumbnail_media_id DROP NOT NULL;

ALTER TABLE public.posts DROP CONSTRAINT IF EXISTS basubasa_posts_erasure_shape_v1;
ALTER TABLE public.posts ADD CONSTRAINT basubasa_posts_erasure_shape_v1 CHECK (
  (erased_at IS NULL AND account_id IS NOT NULL) OR
  (erased_at IS NOT NULL AND account_id IS NULL AND anonymous_alias_id IS NULL AND posting_mode IS NULL
   AND content = '' AND media_id IS NULL AND media_url IS NULL AND deleted_at IS NOT NULL)) NOT VALID;
ALTER TABLE public.posts VALIDATE CONSTRAINT basubasa_posts_erasure_shape_v1;

ALTER TABLE public.reels DROP CONSTRAINT IF EXISTS basubasa_reels_erasure_shape_v1;
ALTER TABLE public.reels ADD CONSTRAINT basubasa_reels_erasure_shape_v1 CHECK (
  (erased_at IS NULL AND account_id IS NOT NULL AND video_media_id IS NOT NULL AND thumbnail_media_id IS NOT NULL) OR
  (erased_at IS NOT NULL AND account_id IS NULL AND anonymous_alias_id IS NULL AND video_media_id IS NULL
   AND thumbnail_media_id IS NULL AND caption IS NULL AND deleted_at IS NOT NULL)) NOT VALID;
ALTER TABLE public.reels VALIDATE CONSTRAINT basubasa_reels_erasure_shape_v1;

-- comments: the original 1..3000 content rule applies to every non-tombstone row.
ALTER TABLE public.comments DROP CONSTRAINT IF EXISTS comments_content_check;
ALTER TABLE public.comments ADD CONSTRAINT comments_content_check CHECK (
  (erased_at IS NULL AND char_length(content) >= 1 AND char_length(content) <= 3000) OR
  (erased_at IS NOT NULL AND content = '')) NOT VALID;
ALTER TABLE public.comments VALIDATE CONSTRAINT comments_content_check;
ALTER TABLE public.comments DROP CONSTRAINT IF EXISTS basubasa_comments_erasure_shape_v1;
ALTER TABLE public.comments ADD CONSTRAINT basubasa_comments_erasure_shape_v1 CHECK (
  ((erased_at IS NULL AND account_id IS NOT NULL) OR
   (erased_at IS NOT NULL AND account_id IS NULL AND anonymous_alias_id IS NULL AND author_mode IS NULL
    AND deleted_at IS NOT NULL AND erasure_hidden_at IS NULL))
  AND (erasure_hidden_at IS NULL OR deleted_at IS NOT NULL)) NOT VALID;
ALTER TABLE public.comments VALIDATE CONSTRAINT basubasa_comments_erasure_shape_v1;

-- reel_comments: the original body rule applies to every non-tombstone row.
ALTER TABLE public.reel_comments DROP CONSTRAINT IF EXISTS reel_comments_body_check;
ALTER TABLE public.reel_comments ADD CONSTRAINT reel_comments_body_check CHECK (
  (erased_at IS NULL AND (
    ((content IS NOT NULL) AND ((char_length(btrim(content)) >= 1) AND (char_length(btrim(content)) <= 3000))
      AND (gif_provider IS NULL) AND (gif_provider_id IS NULL) AND (gif_url IS NULL) AND (gif_preview_url IS NULL))
    OR ((content IS NULL) AND ((gif_provider)::text = 'klipy'::text) AND (gif_provider_id IS NOT NULL)
      AND ((char_length(btrim((gif_provider_id)::text)) >= 1) AND (char_length(btrim((gif_provider_id)::text)) <= 255))
      AND (gif_url IS NOT NULL) AND ((char_length(btrim(gif_url)) >= 1) AND (char_length(btrim(gif_url)) <= 2048))
      AND ((gif_preview_url IS NULL) OR ((char_length(btrim(gif_preview_url)) >= 1) AND (char_length(btrim(gif_preview_url)) <= 2048))))))
  OR (erased_at IS NOT NULL AND content IS NULL AND gif_provider IS NULL AND gif_provider_id IS NULL
      AND gif_url IS NULL AND gif_preview_url IS NULL)) NOT VALID;
ALTER TABLE public.reel_comments VALIDATE CONSTRAINT reel_comments_body_check;
ALTER TABLE public.reel_comments DROP CONSTRAINT IF EXISTS basubasa_reel_comments_erasure_shape_v1;
ALTER TABLE public.reel_comments ADD CONSTRAINT basubasa_reel_comments_erasure_shape_v1 CHECK (
  ((erased_at IS NULL AND account_id IS NOT NULL) OR
   (erased_at IS NOT NULL AND account_id IS NULL AND anonymous_alias_id IS NULL AND author_mode IS NULL
    AND deleted_at IS NOT NULL AND erasure_hidden_at IS NULL))
  AND (erasure_hidden_at IS NULL OR deleted_at IS NOT NULL)) NOT VALID;
ALTER TABLE public.reel_comments VALIDATE CONSTRAINT basubasa_reel_comments_erasure_shape_v1;

-- ---------------------------------------------------------------- row guard (invoker rights)
-- Runs with the caller's identity so current_user is the erasure owner only inside the
-- erasure definer functions.
CREATE OR REPLACE FUNCTION public.basubasa_erasure_row_guard_v1()
RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE n jsonb := to_jsonb(NEW); o jsonb;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF n->>'erased_at' IS NOT NULL OR n->>'erasure_hidden_at' IS NOT NULL THEN
      RAISE EXCEPTION 'Erasure markers cannot be inserted' USING ERRCODE='42501';
    END IF;
    RETURN NEW;
  END IF;
  o := to_jsonb(OLD);
  IF o->>'erased_at' IS NOT NULL THEN
    RAISE EXCEPTION 'Erased tombstones are immutable' USING ERRCODE='55000';
  END IF;
  IF (n->>'erased_at') IS DISTINCT FROM (o->>'erased_at')
     OR (n->>'erasure_hidden_at') IS DISTINCT FROM (o->>'erasure_hidden_at') THEN
    IF current_user <> 'basubasa_erasure_owner' THEN
      RAISE EXCEPTION 'Only account erasure may set erasure markers' USING ERRCODE='42501';
    END IF;
  END IF;
  IF o->>'erasure_hidden_at' IS NOT NULL AND n->>'erased_at' IS NULL
     AND (n->>'erasure_hidden_at' IS NULL OR n->>'deleted_at' IS NULL) THEN
    RAISE EXCEPTION 'Erasure-hidden content cannot be restored' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END $fn$;
REVOKE ALL ON FUNCTION public.basubasa_erasure_row_guard_v1() FROM PUBLIC;
DROP TRIGGER IF EXISTS basubasa_erasure_row_guard_v1 ON public.posts;
CREATE TRIGGER basubasa_erasure_row_guard_v1 BEFORE INSERT OR UPDATE ON public.posts FOR EACH ROW EXECUTE FUNCTION public.basubasa_erasure_row_guard_v1();
DROP TRIGGER IF EXISTS basubasa_erasure_row_guard_v1 ON public.reels;
CREATE TRIGGER basubasa_erasure_row_guard_v1 BEFORE INSERT OR UPDATE ON public.reels FOR EACH ROW EXECUTE FUNCTION public.basubasa_erasure_row_guard_v1();
DROP TRIGGER IF EXISTS basubasa_erasure_row_guard_v1 ON public.comments;
CREATE TRIGGER basubasa_erasure_row_guard_v1 BEFORE INSERT OR UPDATE ON public.comments FOR EACH ROW EXECUTE FUNCTION public.basubasa_erasure_row_guard_v1();
DROP TRIGGER IF EXISTS basubasa_erasure_row_guard_v1 ON public.reel_comments;
CREATE TRIGGER basubasa_erasure_row_guard_v1 BEFORE INSERT OR UPDATE ON public.reel_comments FOR EACH ROW EXECUTE FUNCTION public.basubasa_erasure_row_guard_v1();

-- ---------------------------------------------------------------- owner privileges
GRANT USAGE ON SCHEMA public TO basubasa_erasure_owner, basubasa_erasure_worker;
GRANT SELECT(id,status,deletion_requested_at) ON public.accounts TO basubasa_erasure_owner;
GRANT SELECT(id,account_id) ON public.anonymous_aliases TO basubasa_erasure_owner;
GRANT SELECT(id,account_id,erased_at,deleted_at), DELETE,
      UPDATE(account_id,anonymous_alias_id,posting_mode,content,media_id,media_url,deleted_at,erased_at)
  ON public.posts TO basubasa_erasure_owner;
GRANT SELECT(id,account_id,erased_at,deleted_at), DELETE,
      UPDATE(account_id,anonymous_alias_id,video_media_id,thumbnail_media_id,caption,deleted_at,erased_at)
  ON public.reels TO basubasa_erasure_owner;
GRANT SELECT(id,post_id,account_id,parent_comment_id,erased_at,erasure_hidden_at,deleted_at), DELETE,
      UPDATE(account_id,anonymous_alias_id,author_mode,content,deleted_at,erased_at,erasure_hidden_at)
  ON public.comments TO basubasa_erasure_owner;
GRANT SELECT(id,reel_id,account_id,parent_comment_id,erased_at,erasure_hidden_at,deleted_at), DELETE,
      UPDATE(account_id,anonymous_alias_id,author_mode,content,gif_provider,gif_provider_id,gif_url,gif_preview_url,deleted_at,erased_at,erasure_hidden_at)
  ON public.reel_comments TO basubasa_erasure_owner;
GRANT SELECT(id,actor_account_id,actor_anonymous_alias_id,post_id,comment_id,reel_id,reel_comment_id), DELETE
  ON public.notifications TO basubasa_erasure_owner;
GRANT SELECT(post_id), DELETE ON public.reactions, public.saved_posts TO basubasa_erasure_owner;
GRANT SELECT(reel_id), DELETE ON public.reel_reactions, public.saved_reels TO basubasa_erasure_owner;
DO $$ DECLARE t text; BEGIN
  -- Where these tables carry RLS, the owner needs a matching policy; the column privileges
  -- above remain the bound on what it may read or change. accounts: read only.
  IF (SELECT relrowsecurity FROM pg_class WHERE oid='public.accounts'::regclass)
     AND NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='accounts'
                     AND policyname='basubasa_erasure_owner_accounts_read') THEN
    CREATE POLICY basubasa_erasure_owner_accounts_read ON public.accounts FOR SELECT TO basubasa_erasure_owner USING (true);
  END IF;
  FOREACH t IN ARRAY ARRAY['posts','reels','comments','reel_comments','notifications','reactions','saved_posts',
                           'reel_reactions','saved_reels','anonymous_aliases'] LOOP
    IF (SELECT relrowsecurity FROM pg_class WHERE oid=('public.'||t)::regclass)
       AND NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename=t
                       AND policyname='basubasa_erasure_owner_rw') THEN
      EXECUTE format('CREATE POLICY basubasa_erasure_owner_rw ON public.%I FOR ALL TO basubasa_erasure_owner USING (true) WITH CHECK (true)', t);
    END IF;
  END LOOP;
END $$;

-- ---------------------------------------------------------------- insert guard (definer)
CREATE OR REPLACE FUNCTION public.basubasa_erasure_parent_live_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE n jsonb := to_jsonb(NEW); v_post uuid; v_reel uuid; v_comment uuid; v_reel_comment uuid;
BEGIN
  IF TG_TABLE_NAME = 'comments' THEN
    v_post := NEW.post_id; v_comment := NEW.parent_comment_id;
  ELSIF TG_TABLE_NAME = 'reel_comments' THEN
    v_reel := NEW.reel_id; v_reel_comment := NEW.parent_comment_id;
  ELSE
    v_post := (n->>'post_id')::uuid; v_reel := (n->>'reel_id')::uuid;
    v_comment := (n->>'comment_id')::uuid; v_reel_comment := (n->>'reel_comment_id')::uuid;
  END IF;
  -- FOR KEY SHARE waits for an in-flight erasure (FOR UPDATE) and then reads the committed row.
  IF v_post IS NOT NULL AND EXISTS (SELECT 1 FROM public.posts p WHERE p.id=v_post AND p.erased_at IS NOT NULL FOR KEY SHARE) THEN
    RAISE EXCEPTION 'Content is no longer available' USING ERRCODE='55000';
  END IF;
  IF v_reel IS NOT NULL AND EXISTS (SELECT 1 FROM public.reels r WHERE r.id=v_reel AND r.erased_at IS NOT NULL FOR KEY SHARE) THEN
    RAISE EXCEPTION 'Content is no longer available' USING ERRCODE='55000';
  END IF;
  IF v_comment IS NOT NULL AND EXISTS (SELECT 1 FROM public.comments c WHERE c.id=v_comment
       AND (c.erased_at IS NOT NULL OR c.erasure_hidden_at IS NOT NULL) FOR KEY SHARE) THEN
    RAISE EXCEPTION 'Content is no longer available' USING ERRCODE='55000';
  END IF;
  IF v_reel_comment IS NOT NULL AND EXISTS (SELECT 1 FROM public.reel_comments c WHERE c.id=v_reel_comment
       AND (c.erased_at IS NOT NULL OR c.erasure_hidden_at IS NOT NULL) FOR KEY SHARE) THEN
    RAISE EXCEPTION 'Content is no longer available' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END $fn$;
ALTER FUNCTION public.basubasa_erasure_parent_live_v1() OWNER TO basubasa_erasure_owner;
REVOKE ALL ON FUNCTION public.basubasa_erasure_parent_live_v1() FROM PUBLIC;
DROP TRIGGER IF EXISTS basubasa_erasure_parent_live_v1 ON public.comments;
CREATE TRIGGER basubasa_erasure_parent_live_v1 BEFORE INSERT ON public.comments FOR EACH ROW EXECUTE FUNCTION public.basubasa_erasure_parent_live_v1();
DROP TRIGGER IF EXISTS basubasa_erasure_parent_live_v1 ON public.reel_comments;
CREATE TRIGGER basubasa_erasure_parent_live_v1 BEFORE INSERT ON public.reel_comments FOR EACH ROW EXECUTE FUNCTION public.basubasa_erasure_parent_live_v1();
DROP TRIGGER IF EXISTS basubasa_erasure_parent_live_v1 ON public.reactions;
CREATE TRIGGER basubasa_erasure_parent_live_v1 BEFORE INSERT ON public.reactions FOR EACH ROW EXECUTE FUNCTION public.basubasa_erasure_parent_live_v1();
DROP TRIGGER IF EXISTS basubasa_erasure_parent_live_v1 ON public.saved_posts;
CREATE TRIGGER basubasa_erasure_parent_live_v1 BEFORE INSERT ON public.saved_posts FOR EACH ROW EXECUTE FUNCTION public.basubasa_erasure_parent_live_v1();
DROP TRIGGER IF EXISTS basubasa_erasure_parent_live_v1 ON public.reel_reactions;
CREATE TRIGGER basubasa_erasure_parent_live_v1 BEFORE INSERT ON public.reel_reactions FOR EACH ROW EXECUTE FUNCTION public.basubasa_erasure_parent_live_v1();
DROP TRIGGER IF EXISTS basubasa_erasure_parent_live_v1 ON public.saved_reels;
CREATE TRIGGER basubasa_erasure_parent_live_v1 BEFORE INSERT ON public.saved_reels FOR EACH ROW EXECUTE FUNCTION public.basubasa_erasure_parent_live_v1();
DROP TRIGGER IF EXISTS basubasa_erasure_parent_live_v1 ON public.notifications;
CREATE TRIGGER basubasa_erasure_parent_live_v1 BEFORE INSERT ON public.notifications FOR EACH ROW EXECUTE FUNCTION public.basubasa_erasure_parent_live_v1();

-- ---------------------------------------------------------------- erasure (definer)
-- Called by accountDeletionSafe.deleteOne inside its transaction, after the account row, the
-- owned media and every owned Post/Reel/comment/Story parent are locked FOR UPDATE and every
-- retention blocker has passed. Returns {outcome:'ok', counts} or {outcome:'too_large'}.
CREATE OR REPLACE FUNCTION public.basubasa_account_erasure_hide_v1(p_account uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  max_rows constant integer := 5000;
  v_posts uuid[]; v_reels uuid[]; v_tc uuid[]; v_trc uuid[]; v_hc uuid[] := '{}'; v_hrc uuid[] := '{}';
  v_next uuid[]; v_aliases uuid[]; v_now timestamptz := clock_timestamp();
  c_notif integer; c_react integer; c_hc integer; c_hrc integer; i integer;
BEGIN
  IF p_account IS NULL THEN RAISE EXCEPTION 'Account required' USING ERRCODE='22004'; END IF;
  PERFORM 1 FROM public.accounts a WHERE a.id=p_account AND a.status='pending_deletion'
    AND a.deletion_requested_at IS NOT NULL AND a.deletion_requested_at <= pg_catalog.now() - interval '30 days';
  IF NOT FOUND THEN RAISE EXCEPTION 'Account is not due for erasure' USING ERRCODE='55000'; END IF;
  -- Self-contained parent locks (the caller already holds them; re-locking is idempotent).
  PERFORM 1 FROM public.posts WHERE account_id=p_account ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.reels WHERE account_id=p_account ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.comments WHERE account_id=p_account ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.reel_comments WHERE account_id=p_account ORDER BY id FOR UPDATE;

  -- Owned parents with any other-account (or earlier tombstoned) comment.
  SELECT coalesce(array_agg(p.id ORDER BY p.id),'{}') INTO v_posts FROM public.posts p
   WHERE p.account_id=p_account AND EXISTS (SELECT 1 FROM public.comments c WHERE c.post_id=p.id AND c.account_id IS DISTINCT FROM p_account);
  SELECT coalesce(array_agg(r.id ORDER BY r.id),'{}') INTO v_reels FROM public.reels r
   WHERE r.account_id=p_account AND EXISTS (SELECT 1 FROM public.reel_comments c WHERE c.reel_id=r.id AND c.account_id IS DISTINCT FROM p_account);
  -- Owned comments with any other-account descendant (their cascade would delete it).
  WITH RECURSIVE d(root,id,acct) AS (
    SELECT c.id,c.id,c.account_id FROM public.comments c WHERE c.account_id=p_account
    UNION ALL
    SELECT d.root,ch.id,ch.account_id FROM public.comments ch JOIN d ON ch.parent_comment_id=d.id)
  SELECT coalesce(array_agg(DISTINCT root),'{}') INTO v_tc FROM d WHERE acct IS DISTINCT FROM p_account;
  WITH RECURSIVE d(root,id,acct) AS (
    SELECT c.id,c.id,c.account_id FROM public.reel_comments c WHERE c.account_id=p_account
    UNION ALL
    SELECT d.root,ch.id,ch.account_id FROM public.reel_comments ch JOIN d ON ch.parent_comment_id=d.id)
  SELECT coalesce(array_agg(DISTINCT root),'{}') INTO v_trc FROM d WHERE acct IS DISTINCT FROM p_account;

  -- Other users' content to hide, locked FOR UPDATE until a fixed point: replies created
  -- before a row lock was taken are found on the next pass; after it, the insert guard waits.
  FOR i IN 1..20 LOOP
    WITH RECURSIVE sub(id) AS (
      SELECT c.id FROM public.comments c WHERE c.post_id = ANY(v_posts)
      UNION
      SELECT c.id FROM public.comments c WHERE c.parent_comment_id = ANY(v_tc)
      UNION
      SELECT ch.id FROM public.comments ch JOIN sub ON ch.parent_comment_id=sub.id)
    SELECT coalesce(array_agg(c.id ORDER BY c.id),'{}') INTO v_next FROM public.comments c
     WHERE c.id IN (SELECT id FROM sub) AND c.account_id IS DISTINCT FROM p_account AND c.erased_at IS NULL;
    IF cardinality(v_next) > max_rows THEN RETURN jsonb_build_object('outcome','too_large'); END IF;
    PERFORM 1 FROM public.comments WHERE id = ANY(v_next) ORDER BY id FOR UPDATE;
    EXIT WHEN cardinality(v_next) = cardinality(v_hc);
    v_hc := v_next;
    IF i = 20 THEN RAISE EXCEPTION 'Erasure hide set did not converge' USING ERRCODE='40001'; END IF;
  END LOOP;
  FOR i IN 1..20 LOOP
    WITH RECURSIVE sub(id) AS (
      SELECT c.id FROM public.reel_comments c WHERE c.reel_id = ANY(v_reels)
      UNION
      SELECT c.id FROM public.reel_comments c WHERE c.parent_comment_id = ANY(v_trc)
      UNION
      SELECT ch.id FROM public.reel_comments ch JOIN sub ON ch.parent_comment_id=sub.id)
    SELECT coalesce(array_agg(c.id ORDER BY c.id),'{}') INTO v_next FROM public.reel_comments c
     WHERE c.id IN (SELECT id FROM sub) AND c.account_id IS DISTINCT FROM p_account AND c.erased_at IS NULL;
    IF cardinality(v_next) > max_rows THEN RETURN jsonb_build_object('outcome','too_large'); END IF;
    PERFORM 1 FROM public.reel_comments WHERE id = ANY(v_next) ORDER BY id FOR UPDATE;
    EXIT WHEN cardinality(v_next) = cardinality(v_hrc);
    v_hrc := v_next;
    IF i = 20 THEN RAISE EXCEPTION 'Erasure hide set did not converge' USING ERRCODE='40001'; END IF;
  END LOOP;

  SELECT coalesce(array_agg(id),'{}') INTO v_aliases FROM public.anonymous_aliases WHERE account_id=p_account;
  -- Derived rows: never retain a notification that names the erased account or points at
  -- tombstoned/hidden content; reactions and saves on tombstoned parents are removed.
  DELETE FROM public.notifications n
   WHERE n.actor_account_id = p_account OR n.actor_anonymous_alias_id = ANY(v_aliases)
      OR n.post_id = ANY(v_posts) OR n.reel_id = ANY(v_reels)
      OR n.comment_id = ANY(v_hc || v_tc) OR n.reel_comment_id = ANY(v_hrc || v_trc);
  GET DIAGNOSTICS c_notif = ROW_COUNT;
  DELETE FROM public.reactions WHERE post_id = ANY(v_posts);
  GET DIAGNOSTICS c_react = ROW_COUNT;
  DELETE FROM public.saved_posts WHERE post_id = ANY(v_posts);
  DELETE FROM public.reel_reactions WHERE reel_id = ANY(v_reels);
  DELETE FROM public.saved_reels WHERE reel_id = ANY(v_reels);

  UPDATE public.comments SET deleted_at=coalesce(deleted_at,v_now), erasure_hidden_at=v_now
   WHERE id = ANY(v_hc) AND erasure_hidden_at IS NULL;
  GET DIAGNOSTICS c_hc = ROW_COUNT;
  UPDATE public.reel_comments SET deleted_at=coalesce(deleted_at,v_now), erasure_hidden_at=v_now
   WHERE id = ANY(v_hrc) AND erasure_hidden_at IS NULL;
  GET DIAGNOSTICS c_hrc = ROW_COUNT;
  UPDATE public.comments SET account_id=NULL, anonymous_alias_id=NULL, author_mode=NULL, content='',
         deleted_at=coalesce(deleted_at,v_now), erasure_hidden_at=NULL, erased_at=v_now
   WHERE id = ANY(v_tc) AND account_id=p_account;
  UPDATE public.reel_comments SET account_id=NULL, anonymous_alias_id=NULL, author_mode=NULL, content=NULL,
         gif_provider=NULL, gif_provider_id=NULL, gif_url=NULL, gif_preview_url=NULL,
         deleted_at=coalesce(deleted_at,v_now), erasure_hidden_at=NULL, erased_at=v_now
   WHERE id = ANY(v_trc) AND account_id=p_account;
  UPDATE public.posts SET account_id=NULL, anonymous_alias_id=NULL, posting_mode=NULL, content='',
         media_id=NULL, media_url=NULL, deleted_at=coalesce(deleted_at,v_now), erased_at=v_now
   WHERE id = ANY(v_posts) AND account_id=p_account;
  UPDATE public.reels SET account_id=NULL, anonymous_alias_id=NULL, video_media_id=NULL, thumbnail_media_id=NULL,
         caption=NULL, deleted_at=coalesce(deleted_at,v_now), erased_at=v_now
   WHERE id = ANY(v_reels) AND account_id=p_account;
  RETURN jsonb_build_object('outcome','ok','tombstoned_posts',cardinality(v_posts),'tombstoned_reels',cardinality(v_reels),
    'tombstoned_comments',cardinality(v_tc),'tombstoned_reel_comments',cardinality(v_trc),
    'hidden_comments',c_hc,'hidden_reel_comments',c_hrc,'notifications_deleted',c_notif,'reactions_deleted',c_react);
END $fn$;
ALTER FUNCTION public.basubasa_account_erasure_hide_v1(uuid) OWNER TO basubasa_erasure_owner;
REVOKE ALL ON FUNCTION public.basubasa_account_erasure_hide_v1(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.basubasa_account_erasure_hide_v1(uuid) TO basubasa_erasure_worker;

-- Tombstones with no remaining dependants (e.g. after the commenters were erased too) are
-- deleted leaf-first. Children can no longer be added to a tombstone (insert guard).
CREATE OR REPLACE FUNCTION public.basubasa_erasure_prune_tombstones_v1(p_limit integer)
RETURNS integer LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE total integer := 0; n integer; m integer;
BEGIN
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 1000 THEN RAISE EXCEPTION 'Invalid prune limit' USING ERRCODE='22023'; END IF;
  LOOP
    DELETE FROM public.comments c WHERE c.id IN (
      SELECT t.id FROM public.comments t WHERE t.erased_at IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM public.comments ch WHERE ch.parent_comment_id=t.id)
      ORDER BY t.id LIMIT p_limit FOR UPDATE SKIP LOCKED);
    GET DIAGNOSTICS n = ROW_COUNT; total := total + n;
    DELETE FROM public.reel_comments c WHERE c.id IN (
      SELECT t.id FROM public.reel_comments t WHERE t.erased_at IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM public.reel_comments ch WHERE ch.parent_comment_id=t.id)
      ORDER BY t.id LIMIT p_limit FOR UPDATE SKIP LOCKED);
    GET DIAGNOSTICS m = ROW_COUNT; total := total + m; n := n + m;
    EXIT WHEN n = 0 OR total >= p_limit;
  END LOOP;
  DELETE FROM public.posts p WHERE p.id IN (
    SELECT t.id FROM public.posts t WHERE t.erased_at IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM public.comments c WHERE c.post_id=t.id)
    ORDER BY t.id LIMIT p_limit FOR UPDATE SKIP LOCKED);
  GET DIAGNOSTICS n = ROW_COUNT; total := total + n;
  DELETE FROM public.reels r WHERE r.id IN (
    SELECT t.id FROM public.reels t WHERE t.erased_at IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM public.reel_comments c WHERE c.reel_id=t.id)
    ORDER BY t.id LIMIT p_limit FOR UPDATE SKIP LOCKED);
  GET DIAGNOSTICS n = ROW_COUNT; total := total + n;
  RETURN total;
END $fn$;
ALTER FUNCTION public.basubasa_erasure_prune_tombstones_v1(integer) OWNER TO basubasa_erasure_owner;
REVOKE ALL ON FUNCTION public.basubasa_erasure_prune_tombstones_v1(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.basubasa_erasure_prune_tombstones_v1(integer) TO basubasa_erasure_worker;

-- ---------------------------------------------------------------- identity writer triggers
-- When 20261102_identity_writer_reader_completion is installed, its immutability triggers
-- would refuse the tombstone transition. The single added clause admits exactly the one-way
-- transition erased_at NULL -> NOT NULL, which only basubasa_erasure_owner can perform
-- (column privileges + row guard) and whose resulting shape is pinned by the CHECKs above.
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
    IF OLD.erased_at IS NULL AND NEW.erased_at IS NOT NULL THEN RETURN NEW; END IF; -- 20261106 erasure tombstone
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
    IF OLD.erased_at IS NULL AND NEW.erased_at IS NOT NULL THEN RETURN NEW; END IF; -- 20261106 erasure tombstone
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
    IF OLD.erased_at IS NULL AND NEW.erased_at IS NOT NULL THEN RETURN NEW; END IF; -- 20261106 erasure tombstone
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
COMMIT;
