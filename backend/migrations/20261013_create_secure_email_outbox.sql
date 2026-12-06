-- Additive, transactional migration. Do not apply to production until WSL rehearsal passes.
BEGIN;
CREATE TABLE public.basubasa_email_outbox (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('verification','password-reset','email-change-proof','email-change-notice')),
    recipient VARCHAR(255) NOT NULL,
    payload_encrypted BYTEA NOT NULL,
    nonce BYTEA NOT NULL,
    tag BYTEA NOT NULL,
    dedupe_key TEXT NOT NULL UNIQUE,
    state TEXT NOT NULL DEFAULT 'queued'
      CHECK (state IN ('queued','sending','sent','uncertain','failed','cancelled')),
    attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    lease_expires_at TIMESTAMPTZ,
    provider TEXT,
    provider_message_id TEXT,
    error_class TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    sent_at TIMESTAMPTZ
);
CREATE INDEX basubasa_email_outbox_claim_idx
    ON public.basubasa_email_outbox (next_attempt_at, id) WHERE state = 'queued';
CREATE INDEX basubasa_email_outbox_account_idx
    ON public.basubasa_email_outbox (account_id, created_at DESC);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.basubasa_email_outbox TO socialapp;
GRANT USAGE, SELECT ON SEQUENCE public.basubasa_email_outbox_id_seq TO socialapp;
COMMIT;
