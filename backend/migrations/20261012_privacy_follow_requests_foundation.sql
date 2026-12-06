-- Basubasa privacy foundation, WSL/test only until full access review.
BEGIN;
ALTER TABLE normal_profiles
  ADD COLUMN IF NOT EXISTS is_private BOOLEAN NOT NULL DEFAULT FALSE;
CREATE TABLE IF NOT EXISTS follow_requests (
    requester_account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    target_account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (requester_account_id, target_account_id),
    CONSTRAINT follow_requests_distinct_accounts CHECK (requester_account_id <> target_account_id)
);
CREATE INDEX IF NOT EXISTS idx_follow_requests_incoming
  ON follow_requests (target_account_id, created_at DESC, requester_account_id DESC);
CREATE INDEX IF NOT EXISTS idx_follow_requests_outgoing
  ON follow_requests (requester_account_id, created_at DESC, target_account_id DESC);
COMMIT;
