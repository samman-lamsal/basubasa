-- 20261110 BATCHED STORY / HIGHLIGHT ERASURE (REVIEW ONLY; round 8). Requires 20261106 (HIDE) and
-- 20261108 (batched erasure). Leaves basubasa_account_erasure_batch_v1 unchanged.
-- Stories carry no other users' content: Story views are derived rows of the Story (removed with it,
-- as in the single-transaction path), Highlight items belong to the account's Highlights, and Story
-- reports are an existing retention blocker that defers erasure before any slice runs. Each call
-- deletes at most p_limit Highlights (their items cascade), p_limit Stories (their views and items
-- cascade) and p_limit Story video-upload attestations of media no longer referenced by a Story, in
-- one transaction. Media rows are NOT touched here: the final accountDeletionSafe.deleteOne queues
-- durable delete jobs for every owned media row. Stateless and idempotent.
BEGIN;
DO $$ BEGIN
  IF to_regprocedure('public.basubasa_account_erasure_batch_v1(uuid,integer)') IS NULL THEN
    RAISE EXCEPTION 'Install 20261108_account_erasure_batched first' USING ERRCODE='55000';
  END IF;
END $$;
GRANT SELECT(id,account_id,media_id), DELETE ON public.stories TO basubasa_erasure_owner;
GRANT SELECT(id,account_id), DELETE ON public.story_highlights TO basubasa_erasure_owner;
GRANT SELECT(media_id,owner_account_id), DELETE ON public.story_video_uploads TO basubasa_erasure_owner;
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['stories','story_highlights','story_highlight_items','story_video_uploads'] LOOP
    IF (SELECT relrowsecurity FROM pg_class WHERE oid=('public.'||t)::regclass)
       AND NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename=t AND policyname='basubasa_erasure_owner_rw') THEN
      EXECUTE format('CREATE POLICY basubasa_erasure_owner_rw ON public.%I FOR ALL TO basubasa_erasure_owner USING (true) WITH CHECK (true)', t);
    END IF;
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION public.basubasa_account_erasure_story_batch_v1(p_account uuid, p_limit integer)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE b_highlights uuid[]; b_stories uuid[]; n_h integer; n_s integer; n_u integer; remaining boolean;
BEGIN
  IF p_account IS NULL OR p_limit IS NULL OR p_limit < 1 OR p_limit > 500 THEN
    RAISE EXCEPTION 'Invalid Story erasure batch' USING ERRCODE='22023';
  END IF;
  PERFORM 1 FROM public.accounts a WHERE a.id=p_account AND a.status='pending_deletion'
    AND a.deletion_requested_at IS NOT NULL AND a.deletion_requested_at <= pg_catalog.now() - interval '30 days';
  IF NOT FOUND THEN RAISE EXCEPTION 'Account is not due for erasure' USING ERRCODE='55000'; END IF;
  -- Deterministic slices (ORDER BY id). No separate FOR UPDATE: row locks would need an UPDATE grant the
  -- erasure owner deliberately lacks. The DELETE takes the row locks itself and re-checks ownership; a
  -- concurrently held lock makes the slice wait (lock_timeout) and roll back as a whole.
  SELECT coalesce(array_agg(id ORDER BY id),'{}') INTO b_highlights FROM (SELECT id FROM public.story_highlights
    WHERE account_id=p_account ORDER BY id LIMIT p_limit) s;
  SELECT coalesce(array_agg(id ORDER BY id),'{}') INTO b_stories FROM (SELECT id FROM public.stories
    WHERE account_id=p_account ORDER BY id LIMIT p_limit) s;
  DELETE FROM public.story_highlights WHERE id = ANY(b_highlights) AND account_id=p_account;
  GET DIAGNOSTICS n_h = ROW_COUNT;
  DELETE FROM public.stories WHERE id = ANY(b_stories) AND account_id=p_account;
  GET DIAGNOSTICS n_s = ROW_COUNT;
  DELETE FROM public.story_video_uploads u WHERE u.owner_account_id=p_account AND u.media_id IN (
    SELECT x.media_id FROM public.story_video_uploads x WHERE x.owner_account_id=p_account
      AND NOT EXISTS (SELECT 1 FROM public.stories s WHERE s.media_id=x.media_id)
    ORDER BY x.media_id LIMIT p_limit);
  GET DIAGNOSTICS n_u = ROW_COUNT;
  remaining := EXISTS (SELECT 1 FROM public.story_highlights WHERE account_id=p_account)
    OR EXISTS (SELECT 1 FROM public.stories WHERE account_id=p_account)
    OR EXISTS (SELECT 1 FROM public.story_video_uploads WHERE owner_account_id=p_account);
  RETURN jsonb_build_object('outcome','ok','remaining',remaining,'highlights',n_h,'stories',n_s,'video_uploads',n_u);
END $fn$;
ALTER FUNCTION public.basubasa_account_erasure_story_batch_v1(uuid,integer) OWNER TO basubasa_erasure_owner;
REVOKE ALL ON FUNCTION public.basubasa_account_erasure_story_batch_v1(uuid,integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.basubasa_account_erasure_story_batch_v1(uuid,integer) TO basubasa_erasure_worker;
COMMIT;
