-- Rollback for 20261108_account_erasure_batched_REVIEW_ONLY.sql (REVIEW ONLY).
-- Safe at any time: batches commit consistent HIDE states, so a partially processed account is simply
-- finished later by accountDeletionSafe.deleteOne (or by batches after re-install). Stop batch workers first.
BEGIN;
REVOKE EXECUTE ON FUNCTION public.basubasa_account_erasure_batch_v1(uuid,integer) FROM basubasa_erasure_worker;
DROP FUNCTION public.basubasa_account_erasure_batch_v1(uuid,integer);
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['follows','follow_requests','blocks','story_views'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS basubasa_erasure_owner_rw ON public.%I', t);
  END LOOP;
END $$;
REVOKE ALL ON public.follows, public.follow_requests, public.blocks, public.story_views FROM basubasa_erasure_owner;
REVOKE SELECT(account_id) ON public.reactions, public.saved_posts, public.reel_reactions, public.saved_reels FROM basubasa_erasure_owner;
REVOKE SELECT(recipient_account_id) ON public.notifications FROM basubasa_erasure_owner;
-- post_id/reel_id SELECT on reactions/saves is shared with 20261106 and intentionally kept.
REVOKE SELECT(context_id), DELETE ON public.anonymous_aliases FROM basubasa_erasure_owner;
REVOKE SELECT(anonymous_alias_id) ON public.posts, public.comments, public.reels, public.reel_comments FROM basubasa_erasure_owner;
COMMIT;
