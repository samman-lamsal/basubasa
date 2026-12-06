BEGIN;
CREATE TABLE public.email_change_requests (
    token_hash TEXT PRIMARY KEY,
    account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
    original_email VARCHAR(255) NOT NULL,
    new_email VARCHAR(255) NOT NULL,
    account_auth_version INTEGER NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ,
    CONSTRAINT email_change_email_diff CHECK (original_email <> new_email),
    CONSTRAINT email_change_expiry_valid CHECK (expires_at > created_at)
);
CREATE UNIQUE INDEX email_change_one_pending_per_account
    ON public.email_change_requests (account_id) WHERE used_at IS NULL;
CREATE INDEX email_change_requests_cooldown_idx
    ON public.email_change_requests (account_id, created_at DESC);
COMMIT;
