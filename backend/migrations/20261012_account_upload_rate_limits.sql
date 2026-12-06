BEGIN;

CREATE TABLE IF NOT EXISTS
public.basubasa_upload_rate_counters (
    account_id UUID NOT NULL,
    upload_kind TEXT NOT NULL
        CHECK (upload_kind IN ('image', 'avatar', 'reel')),
    window_start TIMESTAMPTZ NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0
        CHECK (attempts >= 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    PRIMARY KEY (account_id, upload_kind)
);

GRANT SELECT, INSERT, UPDATE
ON public.basubasa_upload_rate_counters
TO socialapp;

COMMIT;
