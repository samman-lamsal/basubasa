BEGIN;

CREATE TABLE IF NOT EXISTS public.media_delivery_reviews (
    id UUID PRIMARY KEY,
    media_id UUID NOT NULL,
    reviewer_account_id UUID NOT NULL,
    decision VARCHAR(20) NOT NULL
        CHECK (decision IN ('approve', 'reject', 'revoke')),
    note TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS media_delivery_reviews_media_idx
ON public.media_delivery_reviews(media_id, created_at DESC);

COMMIT;
