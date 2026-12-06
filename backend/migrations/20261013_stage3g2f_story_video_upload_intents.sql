-- WSL disposable socialapp_test only; first stage of crash recovery.
-- Journal entries exist independently of media_assets so crashes cannot erase
-- evidence of a successfully uploaded but uncommitted R2 object.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
CREATE TABLE public.story_video_upload_intents (
  media_id uuid PRIMARY KEY,
  owner_account_id uuid NULL REFERENCES public.accounts(id) ON DELETE SET NULL,
  object_key text NOT NULL UNIQUE,
  status varchar(32) NOT NULL DEFAULT 'uploading'
    CHECK(status IN ('uploading','committed','needs_reconciliation')),
  created_at timestamptz NOT NULL DEFAULT NOW(),
  updated_at timestamptz NOT NULL DEFAULT NOW(),
  CONSTRAINT story_video_intent_prefix CHECK(
    object_key ~ '^reels/videos/[a-f0-9-]{36}\.mp4$'
  )
);
CREATE INDEX story_video_intent_state_age_idx
  ON public.story_video_upload_intents(status,created_at);
DO $grant$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='socialapp') THEN
   GRANT SELECT,INSERT,UPDATE ON public.story_video_upload_intents TO socialapp;
 END IF;
END $grant$;
COMMIT;
