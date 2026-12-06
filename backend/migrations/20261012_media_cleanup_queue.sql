BEGIN;

CREATE TABLE IF NOT EXISTS
public.basubasa_media_cleanup_queue (
    media_id UUID PRIMARY KEY
        REFERENCES public.media_assets(id)
        ON DELETE RESTRICT,

    state TEXT NOT NULL DEFAULT 'candidate'
        CHECK (state IN ('candidate', 'held')),

    eligible_at TIMESTAMPTZ NOT NULL,
    first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS
public.basubasa_media_cleanup_holds (
    media_id UUID PRIMARY KEY
        REFERENCES public.media_assets(id)
        ON DELETE RESTRICT,

    reason TEXT NOT NULL
        CHECK (LENGTH(TRIM(reason)) > 0),

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS
basubasa_cleanup_queue_state_idx
ON public.basubasa_media_cleanup_queue
(state, eligible_at);

GRANT SELECT, INSERT, UPDATE
ON public.basubasa_media_cleanup_queue
TO socialapp;

GRANT SELECT
ON public.basubasa_media_cleanup_holds
TO socialapp;

COMMIT;
