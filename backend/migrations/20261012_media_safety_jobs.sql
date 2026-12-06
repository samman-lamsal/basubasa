BEGIN;

CREATE TABLE IF NOT EXISTS media_safety_jobs (
    media_id UUID PRIMARY KEY
        REFERENCES media_assets(id) ON DELETE CASCADE,

    status VARCHAR(20) NOT NULL DEFAULT 'queued'
        CHECK (
            status IN (
                'queued',
                'processing',
                'clear',
                'review',
                'blocked',
                'error'
            )
        ),

    attempts INTEGER NOT NULL DEFAULT 0
        CHECK (attempts >= 0),

    next_attempt_at TIMESTAMPTZ NOT NULL
        DEFAULT NOW(),

    lease_expires_at TIMESTAMPTZ,

    model_provider VARCHAR(80),
    model_version VARCHAR(100),

    result_summary JSONB NOT NULL
        DEFAULT '{}'::jsonb,

    last_error_code VARCHAR(80),

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at TIMESTAMPTZ,

    CONSTRAINT media_safety_jobs_summary_check
        CHECK (
            jsonb_typeof(result_summary) = 'object'
        )
);

CREATE INDEX IF NOT EXISTS
    media_safety_jobs_queue_idx
ON media_safety_jobs (
    next_attempt_at,
    created_at
)
WHERE status IN ('queued', 'error');

CREATE INDEX IF NOT EXISTS
    media_safety_jobs_status_idx
ON media_safety_jobs (
    status,
    updated_at
);

COMMIT;
