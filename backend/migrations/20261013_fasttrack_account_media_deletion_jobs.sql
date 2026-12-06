-- WSL test first. New outbox has NO account/media foreign keys by design:
-- account deletion cannot delete a pending storage-removal record.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
CREATE TABLE public.basubasa_account_media_delete_jobs (
    media_id uuid PRIMARY KEY,
    storage_provider text NOT NULL CHECK(storage_provider IN ('local','r2')),
    object_key text NOT NULL,
    media_type text NOT NULL CHECK(media_type IN ('image','video')),
    mime_type text NOT NULL,
    size_bytes bigint NOT NULL CHECK(size_bytes > 0),
    state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','retry','complete')),
    created_at timestamptz NOT NULL DEFAULT now(),
    next_attempt_at timestamptz NOT NULL DEFAULT now(),
    attempt_count integer NOT NULL DEFAULT 0 CHECK(attempt_count >= 0),
    last_error text,
    completed_at timestamptz,
    CONSTRAINT basubasa_account_delete_unique_storage UNIQUE (storage_provider,object_key)
);
CREATE INDEX basubasa_account_delete_jobs_due_idx
 ON public.basubasa_account_media_delete_jobs(state,next_attempt_at)
 WHERE state IN ('pending','retry');
DO $grant$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname = 'socialapp') THEN
    GRANT SELECT,INSERT,UPDATE ON public.basubasa_account_media_delete_jobs TO socialapp;
 END IF;
END $grant$;
COMMIT;
