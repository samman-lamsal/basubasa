-- Stage 3G2B: normalized video duration is server-attested, not client-provided.
-- Run transactionally ONLY on disposable socialapp_test for this package.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
CREATE TABLE public.story_video_uploads (
  media_id uuid PRIMARY KEY REFERENCES public.media_assets(id) ON DELETE CASCADE,
  owner_account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE RESTRICT,
  duration_ms integer NOT NULL CHECK(duration_ms BETWEEN 1 AND 30000),
  width integer NOT NULL CHECK(width=720),
  height integer NOT NULL CHECK(height=1280),
  created_at timestamptz NOT NULL DEFAULT NOW()
);
CREATE INDEX story_video_uploads_owner_idx ON public.story_video_uploads(owner_account_id,created_at DESC);
DO $grant$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='socialapp') THEN
    GRANT SELECT,INSERT ON public.story_video_uploads TO socialapp;
 END IF;
END $grant$;
COMMIT;
