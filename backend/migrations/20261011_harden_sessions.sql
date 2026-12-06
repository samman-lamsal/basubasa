-- Basubasa session hardening

CREATE UNIQUE INDEX IF NOT EXISTS
    sessions_refresh_token_hash_key
ON sessions (refresh_token_hash);

CREATE INDEX IF NOT EXISTS
    idx_sessions_expiry
ON sessions (expires_at);
