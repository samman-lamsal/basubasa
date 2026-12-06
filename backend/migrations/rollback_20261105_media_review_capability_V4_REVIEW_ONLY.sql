-- Rollback for 20261105_media_review_capability_V4_REVIEW_ONLY.sql (REVIEW ONLY).
-- Refuses while the runtime still holds the delivery-state grant: removing the V4 guard
-- triggers first would let the runtime approve media without a moderator permit.
BEGIN;
DO $$ BEGIN
  IF has_column_privilege('socialapp','public.media_assets','public_delivery_status','UPDATE')
     OR has_column_privilege('socialapp','public.media_assets','public_delivery_approved_at','UPDATE')
     OR has_table_privilege('socialapp','public.media_delivery_reviews','INSERT') THEN
    RAISE EXCEPTION 'Roll back 20261105_runtime_social_privileges first (runtime still holds delivery-state privileges)';
  END IF;
END $$;
DROP TRIGGER IF EXISTS media_review_write_guard ON public.media_assets;
DROP TRIGGER IF EXISTS media_review_audit_guard ON public.media_delivery_reviews;
DROP FUNCTION IF EXISTS public.basubasa_media_review_authorize_v1(text,text);
DROP FUNCTION IF EXISTS public.basubasa_media_review_live_v1();
DROP SCHEMA IF EXISTS basubasa_media_review_private CASCADE; -- key, permits, guard functions
-- The NOLOGIN owner role is left for a separately reviewed role cleanup.
COMMIT;
