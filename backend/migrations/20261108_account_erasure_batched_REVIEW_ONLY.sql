-- 20261108 BATCHED ACCOUNT ERASURE (REVIEW ONLY; round 7). Requires 20261106_account_erasure_hide.
-- Extends the accepted HIDE design to large accounts with bounded transactions. Each call of
-- basubasa_account_erasure_batch_v1 processes at most p_limit owned parents per kind plus bounded
-- relationship rows, in ONE transaction, applying exactly the HIDE rules of
-- basubasa_account_erasure_hide_v1 to that slice:
--   * an owned Post/Reel/comment with other users' dependants becomes an identity-free tombstone and
--     those dependants are hidden (retained, owned by their authors);
--   * otherwise it is deleted;
--   * reactions, saves, follows, follow requests, blocks, Story views, notifications and anonymous
--     aliases of the account are deleted in bounded slices.
-- It is stateless and idempotent: every call recomputes from committed state, so an interrupted
-- or restarted job simply continues. The account stays pending_deletion (already excluded from
-- every reader) until the final accountDeletionSafe.deleteOne, which runs the full HIDE function
-- for anything that arrived late and removes the account row. Each batch commits a consistent
-- state: no slice ever exposes erased content or identity.
BEGIN;
DO $$ BEGIN
  IF to_regprocedure('public.basubasa_account_erasure_hide_v1(uuid)') IS NULL THEN
    RAISE EXCEPTION 'Install 20261106_account_erasure_hide first' USING ERRCODE='55000';
  END IF;
END $$;

GRANT SELECT(follower_account_id,followed_account_id), DELETE ON public.follows TO basubasa_erasure_owner;
GRANT SELECT(requester_account_id,target_account_id), DELETE ON public.follow_requests TO basubasa_erasure_owner;
GRANT SELECT(blocker_account_id,blocked_account_id), DELETE ON public.blocks TO basubasa_erasure_owner;
GRANT SELECT(viewer_account_id,story_id), DELETE ON public.story_views TO basubasa_erasure_owner;
GRANT SELECT(account_id) ON public.reactions, public.saved_posts, public.reel_reactions, public.saved_reels TO basubasa_erasure_owner;
GRANT SELECT(post_id) ON public.reactions, public.saved_posts TO basubasa_erasure_owner;
GRANT SELECT(reel_id) ON public.reel_reactions, public.saved_reels TO basubasa_erasure_owner;
GRANT SELECT(recipient_account_id) ON public.notifications TO basubasa_erasure_owner;
GRANT SELECT(id,account_id,context_id), DELETE ON public.anonymous_aliases TO basubasa_erasure_owner;
GRANT SELECT(anonymous_alias_id) ON public.posts, public.comments, public.reels, public.reel_comments TO basubasa_erasure_owner; -- alias reference check
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['follows','follow_requests','blocks','story_views'] LOOP
    IF (SELECT relrowsecurity FROM pg_class WHERE oid=('public.'||t)::regclass)
       AND NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename=t AND policyname='basubasa_erasure_owner_rw') THEN
      EXECUTE format('CREATE POLICY basubasa_erasure_owner_rw ON public.%I FOR ALL TO basubasa_erasure_owner USING (true) WITH CHECK (true)', t);
    END IF;
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION public.basubasa_account_erasure_batch_v1(p_account uuid, p_limit integer)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  max_hidden constant integer := 5000;
  v_now timestamptz := clock_timestamp();
  b_posts uuid[]; b_reels uuid[]; b_comments uuid[]; b_rcomments uuid[];
  t_posts uuid[]; t_reels uuid[]; t_comments uuid[]; t_rcomments uuid[];
  v_hc uuid[] := '{}'; v_hrc uuid[] := '{}'; v_next uuid[]; v_aliases uuid[];
  n_deleted integer := 0; n integer; i integer; remaining boolean;
BEGIN
  IF p_account IS NULL OR p_limit IS NULL OR p_limit < 1 OR p_limit > 500 THEN
    RAISE EXCEPTION 'Invalid erasure batch' USING ERRCODE='22023';
  END IF;
  PERFORM 1 FROM public.accounts a WHERE a.id=p_account AND a.status='pending_deletion'
    AND a.deletion_requested_at IS NOT NULL AND a.deletion_requested_at <= pg_catalog.now() - interval '30 days';
  IF NOT FOUND THEN RAISE EXCEPTION 'Account is not due for erasure' USING ERRCODE='55000'; END IF;

  -- Bounded owned slices, locked FOR UPDATE (blocks new FK references to them).
  SELECT coalesce(array_agg(id ORDER BY id),'{}') INTO b_comments FROM (SELECT id FROM public.comments
    WHERE account_id=p_account ORDER BY id LIMIT p_limit FOR UPDATE) s;
  SELECT coalesce(array_agg(id ORDER BY id),'{}') INTO b_rcomments FROM (SELECT id FROM public.reel_comments
    WHERE account_id=p_account ORDER BY id LIMIT p_limit FOR UPDATE) s;
  SELECT coalesce(array_agg(id ORDER BY id),'{}') INTO b_posts FROM (SELECT id FROM public.posts
    WHERE account_id=p_account ORDER BY id LIMIT p_limit FOR UPDATE) s;
  SELECT coalesce(array_agg(id ORDER BY id),'{}') INTO b_reels FROM (SELECT id FROM public.reels
    WHERE account_id=p_account ORDER BY id LIMIT p_limit FOR UPDATE) s;

  -- Which owned rows in the slice have other users' (or earlier tombstoned) dependants.
  WITH RECURSIVE d(root,id,acct) AS (
    SELECT c.id,c.id,c.account_id FROM public.comments c WHERE c.id = ANY(b_comments)
    UNION ALL SELECT d.root,ch.id,ch.account_id FROM public.comments ch JOIN d ON ch.parent_comment_id=d.id)
  SELECT coalesce(array_agg(DISTINCT root),'{}') INTO t_comments FROM d WHERE acct IS DISTINCT FROM p_account;
  WITH RECURSIVE d(root,id,acct) AS (
    SELECT c.id,c.id,c.account_id FROM public.reel_comments c WHERE c.id = ANY(b_rcomments)
    UNION ALL SELECT d.root,ch.id,ch.account_id FROM public.reel_comments ch JOIN d ON ch.parent_comment_id=d.id)
  SELECT coalesce(array_agg(DISTINCT root),'{}') INTO t_rcomments FROM d WHERE acct IS DISTINCT FROM p_account;
  SELECT coalesce(array_agg(p.id ORDER BY p.id),'{}') INTO t_posts FROM public.posts p WHERE p.id = ANY(b_posts)
    AND EXISTS (SELECT 1 FROM public.comments c WHERE c.post_id=p.id AND c.account_id IS DISTINCT FROM p_account);
  SELECT coalesce(array_agg(r.id ORDER BY r.id),'{}') INTO t_reels FROM public.reels r WHERE r.id = ANY(b_reels)
    AND EXISTS (SELECT 1 FROM public.reel_comments c WHERE c.reel_id=r.id AND c.account_id IS DISTINCT FROM p_account);

  -- Dependants to hide (fixed point: replies created before a row lock are found on the next pass).
  FOR i IN 1..20 LOOP
    WITH RECURSIVE sub(id) AS (
      SELECT c.id FROM public.comments c WHERE c.post_id = ANY(t_posts)
      UNION SELECT c.id FROM public.comments c WHERE c.parent_comment_id = ANY(t_comments)
      UNION SELECT ch.id FROM public.comments ch JOIN sub ON ch.parent_comment_id=sub.id)
    SELECT coalesce(array_agg(c.id ORDER BY c.id),'{}') INTO v_next FROM public.comments c
     WHERE c.id IN (SELECT id FROM sub) AND c.account_id IS DISTINCT FROM p_account AND c.erased_at IS NULL;
    IF cardinality(v_next) > max_hidden THEN RETURN jsonb_build_object('outcome','too_large'); END IF;
    PERFORM 1 FROM public.comments WHERE id = ANY(v_next) ORDER BY id FOR UPDATE;
    EXIT WHEN cardinality(v_next) = cardinality(v_hc);
    v_hc := v_next;
    IF i = 20 THEN RAISE EXCEPTION 'Erasure hide set did not converge' USING ERRCODE='40001'; END IF;
  END LOOP;
  FOR i IN 1..20 LOOP
    WITH RECURSIVE sub(id) AS (
      SELECT c.id FROM public.reel_comments c WHERE c.reel_id = ANY(t_reels)
      UNION SELECT c.id FROM public.reel_comments c WHERE c.parent_comment_id = ANY(t_rcomments)
      UNION SELECT ch.id FROM public.reel_comments ch JOIN sub ON ch.parent_comment_id=sub.id)
    SELECT coalesce(array_agg(c.id ORDER BY c.id),'{}') INTO v_next FROM public.reel_comments c
     WHERE c.id IN (SELECT id FROM sub) AND c.account_id IS DISTINCT FROM p_account AND c.erased_at IS NULL;
    IF cardinality(v_next) > max_hidden THEN RETURN jsonb_build_object('outcome','too_large'); END IF;
    PERFORM 1 FROM public.reel_comments WHERE id = ANY(v_next) ORDER BY id FOR UPDATE;
    EXIT WHEN cardinality(v_next) = cardinality(v_hrc);
    v_hrc := v_next;
    IF i = 20 THEN RAISE EXCEPTION 'Erasure hide set did not converge' USING ERRCODE='40001'; END IF;
  END LOOP;

  SELECT coalesce(array_agg(id),'{}') INTO v_aliases FROM public.anonymous_aliases WHERE account_id=p_account;
  -- Derived rows of this slice, and every notification that names the account or its aliases.
  DELETE FROM public.notifications nt WHERE nt.id IN (SELECT x.id FROM public.notifications x
    WHERE x.actor_account_id=p_account OR x.actor_anonymous_alias_id = ANY(v_aliases) OR x.recipient_account_id=p_account
       OR x.post_id = ANY(b_posts) OR x.reel_id = ANY(b_reels)
       OR x.comment_id = ANY(v_hc || b_comments) OR x.reel_comment_id = ANY(v_hrc || b_rcomments)
    ORDER BY x.id LIMIT 20000);
  DELETE FROM public.reactions WHERE post_id = ANY(t_posts);
  DELETE FROM public.saved_posts WHERE post_id = ANY(t_posts);
  DELETE FROM public.reel_reactions WHERE reel_id = ANY(t_reels);
  DELETE FROM public.saved_reels WHERE reel_id = ANY(t_reels);

  -- Hide, tombstone (same shapes as the HIDE function), then delete the rest of the slice.
  UPDATE public.comments SET deleted_at=coalesce(deleted_at,v_now), erasure_hidden_at=v_now
   WHERE id = ANY(v_hc) AND erasure_hidden_at IS NULL;
  UPDATE public.reel_comments SET deleted_at=coalesce(deleted_at,v_now), erasure_hidden_at=v_now
   WHERE id = ANY(v_hrc) AND erasure_hidden_at IS NULL;
  UPDATE public.comments SET account_id=NULL, anonymous_alias_id=NULL, author_mode=NULL, content='',
         deleted_at=coalesce(deleted_at,v_now), erasure_hidden_at=NULL, erased_at=v_now
   WHERE id = ANY(t_comments) AND account_id=p_account;
  UPDATE public.reel_comments SET account_id=NULL, anonymous_alias_id=NULL, author_mode=NULL, content=NULL,
         gif_provider=NULL, gif_provider_id=NULL, gif_url=NULL, gif_preview_url=NULL,
         deleted_at=coalesce(deleted_at,v_now), erasure_hidden_at=NULL, erased_at=v_now
   WHERE id = ANY(t_rcomments) AND account_id=p_account;
  UPDATE public.posts SET account_id=NULL, anonymous_alias_id=NULL, posting_mode=NULL, content='',
         media_id=NULL, media_url=NULL, deleted_at=coalesce(deleted_at,v_now), erased_at=v_now
   WHERE id = ANY(t_posts) AND account_id=p_account;
  UPDATE public.reels SET account_id=NULL, anonymous_alias_id=NULL, video_media_id=NULL, thumbnail_media_id=NULL,
         caption=NULL, deleted_at=coalesce(deleted_at,v_now), erased_at=v_now
   WHERE id = ANY(t_reels) AND account_id=p_account;
  DELETE FROM public.comments WHERE id = ANY(b_comments) AND account_id=p_account;
  GET DIAGNOSTICS n = ROW_COUNT; n_deleted := n_deleted + n;
  DELETE FROM public.reel_comments WHERE id = ANY(b_rcomments) AND account_id=p_account;
  GET DIAGNOSTICS n = ROW_COUNT; n_deleted := n_deleted + n;
  DELETE FROM public.posts WHERE id = ANY(b_posts) AND account_id=p_account;
  GET DIAGNOSTICS n = ROW_COUNT; n_deleted := n_deleted + n;
  DELETE FROM public.reels WHERE id = ANY(b_reels) AND account_id=p_account;
  GET DIAGNOSTICS n = ROW_COUNT; n_deleted := n_deleted + n;

  -- Bounded relationship slices (each table at most p_limit*4 rows per batch).
  DELETE FROM public.reactions WHERE account_id=p_account AND post_id IN (SELECT post_id FROM public.reactions WHERE account_id=p_account ORDER BY post_id LIMIT p_limit*4);
  DELETE FROM public.saved_posts WHERE account_id=p_account AND post_id IN (SELECT post_id FROM public.saved_posts WHERE account_id=p_account ORDER BY post_id LIMIT p_limit*4);
  DELETE FROM public.reel_reactions WHERE account_id=p_account AND reel_id IN (SELECT reel_id FROM public.reel_reactions WHERE account_id=p_account ORDER BY reel_id LIMIT p_limit*4);
  DELETE FROM public.saved_reels WHERE account_id=p_account AND reel_id IN (SELECT reel_id FROM public.saved_reels WHERE account_id=p_account ORDER BY reel_id LIMIT p_limit*4);
  DELETE FROM public.follows WHERE (follower_account_id,followed_account_id) IN (SELECT follower_account_id,followed_account_id FROM public.follows
    WHERE follower_account_id=p_account OR followed_account_id=p_account ORDER BY 1,2 LIMIT p_limit*4);
  DELETE FROM public.follow_requests WHERE (requester_account_id,target_account_id) IN (SELECT requester_account_id,target_account_id FROM public.follow_requests
    WHERE requester_account_id=p_account OR target_account_id=p_account ORDER BY 1,2 LIMIT p_limit*4);
  DELETE FROM public.blocks WHERE (blocker_account_id,blocked_account_id) IN (SELECT blocker_account_id,blocked_account_id FROM public.blocks
    WHERE blocker_account_id=p_account OR blocked_account_id=p_account ORDER BY 1,2 LIMIT p_limit*4);
  DELETE FROM public.story_views WHERE viewer_account_id=p_account AND story_id IN (SELECT story_id FROM public.story_views WHERE viewer_account_id=p_account ORDER BY story_id LIMIT p_limit*4);
  -- Aliases no longer referenced by any of the account's remaining content.
  DELETE FROM public.anonymous_aliases aa WHERE aa.id IN (SELECT x.id FROM public.anonymous_aliases x WHERE x.account_id=p_account
    AND NOT EXISTS (SELECT 1 FROM public.posts p WHERE p.anonymous_alias_id=x.id)
    AND NOT EXISTS (SELECT 1 FROM public.comments c WHERE c.anonymous_alias_id=x.id)
    AND NOT EXISTS (SELECT 1 FROM public.reels r WHERE r.anonymous_alias_id=x.id)
    AND NOT EXISTS (SELECT 1 FROM public.reel_comments c WHERE c.anonymous_alias_id=x.id)
    AND NOT EXISTS (SELECT 1 FROM public.notifications nn WHERE nn.actor_anonymous_alias_id=x.id)
    ORDER BY x.id LIMIT p_limit*4);

  remaining := EXISTS (SELECT 1 FROM public.posts WHERE account_id=p_account)
    OR EXISTS (SELECT 1 FROM public.reels WHERE account_id=p_account)
    OR EXISTS (SELECT 1 FROM public.comments WHERE account_id=p_account)
    OR EXISTS (SELECT 1 FROM public.reel_comments WHERE account_id=p_account)
    OR EXISTS (SELECT 1 FROM public.reactions WHERE account_id=p_account)
    OR EXISTS (SELECT 1 FROM public.saved_posts WHERE account_id=p_account)
    OR EXISTS (SELECT 1 FROM public.reel_reactions WHERE account_id=p_account)
    OR EXISTS (SELECT 1 FROM public.saved_reels WHERE account_id=p_account)
    OR EXISTS (SELECT 1 FROM public.follows WHERE follower_account_id=p_account OR followed_account_id=p_account)
    OR EXISTS (SELECT 1 FROM public.follow_requests WHERE requester_account_id=p_account OR target_account_id=p_account)
    OR EXISTS (SELECT 1 FROM public.blocks WHERE blocker_account_id=p_account OR blocked_account_id=p_account)
    OR EXISTS (SELECT 1 FROM public.story_views WHERE viewer_account_id=p_account)
    OR EXISTS (SELECT 1 FROM public.notifications WHERE recipient_account_id=p_account OR actor_account_id=p_account)
    OR (SELECT count(*) FROM public.anonymous_aliases WHERE account_id=p_account) > 0;
  RETURN jsonb_build_object('outcome','ok','remaining',remaining,'deleted',n_deleted,
    'tombstoned',cardinality(t_posts)+cardinality(t_reels)+cardinality(t_comments)+cardinality(t_rcomments),
    'hidden',cardinality(v_hc)+cardinality(v_hrc));
END $fn$;
ALTER FUNCTION public.basubasa_account_erasure_batch_v1(uuid,integer) OWNER TO basubasa_erasure_owner;
REVOKE ALL ON FUNCTION public.basubasa_account_erasure_batch_v1(uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.basubasa_account_erasure_batch_v1(uuid,integer) TO basubasa_erasure_worker;
COMMIT;
