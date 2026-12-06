BEGIN;

ALTER TABLE public.media_assets
ADD COLUMN IF NOT EXISTS
public_delivery_status VARCHAR(16)
NOT NULL DEFAULT 'pending'
CHECK (
    public_delivery_status IN (
        'pending',
        'approved',
        'rejected',
        'revoked'
    )
);

COMMIT;
