-- Rollback for 20261110_account_erasure_story_batch_REVIEW_ONLY.sql (REVIEW ONLY). Safe at any time:
-- each slice commits a consistent state; deleteOne / later batches finish a partially processed account.
BEGIN;
REVOKE EXECUTE ON FUNCTION public.basubasa_account_erasure_story_batch_v1(uuid,integer) FROM basubasa_erasure_worker;
DROP FUNCTION public.basubasa_account_erasure_story_batch_v1(uuid,integer);
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['stories','story_highlights','story_highlight_items','story_video_uploads'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS basubasa_erasure_owner_rw ON public.%I', t);
  END LOOP;
END $$;
REVOKE ALL ON public.stories, public.story_highlights, public.story_video_uploads FROM basubasa_erasure_owner;
COMMIT;
