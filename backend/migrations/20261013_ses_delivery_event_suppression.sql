-- Apply only after independent rehearsal in isolated staging DB.
BEGIN;
CREATE TABLE public.basubasa_email_suppression (
    recipient_hash CHAR(64) PRIMARY KEY,
    reason TEXT NOT NULL CHECK (reason IN ('bounce','complaint')),
    source_message_id TEXT NOT NULL,
    event_fingerprint CHAR(64) NOT NULL,
    first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.basubasa_email_outbox ADD COLUMN delivery_outcome TEXT
    CHECK (delivery_outcome IN ('bounce','complaint'));
CREATE INDEX basubasa_email_outbox_provider_receipt_idx
    ON public.basubasa_email_outbox(provider_message_id)
    WHERE provider='ses' AND provider_message_id IS NOT NULL;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.basubasa_email_suppression TO socialapp;
COMMIT;
