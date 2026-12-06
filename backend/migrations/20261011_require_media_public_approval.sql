BEGIN;

ALTER TABLE public.media_assets
ADD COLUMN IF NOT EXISTS
    public_delivery_approved_at TIMESTAMPTZ;

COMMIT;
