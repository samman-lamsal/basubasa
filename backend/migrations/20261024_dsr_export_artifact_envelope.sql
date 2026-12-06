-- STAGING ONLY until accepted. DSR export delivery uses private, encrypted DB
-- artifacts instead of mixing privacy exports with the fenced R2 media pipeline.
-- The trusted generation worker and effective role grants are NOT accepted here.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
ALTER TABLE public.basubasa_data_subject_requests
  ADD CONSTRAINT basubasa_dsr_id_owner_unique UNIQUE(id,account_id);
CREATE TABLE public.basubasa_dsr_export_artifacts (
  request_id uuid PRIMARY KEY REFERENCES public.basubasa_data_subject_requests(id) ON DELETE CASCADE,
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  CONSTRAINT dsr_artifact_owner_binding FOREIGN KEY (request_id,account_id)
    REFERENCES public.basubasa_data_subject_requests(id,account_id) ON DELETE CASCADE,
  encrypted_payload bytea NOT NULL CHECK (octet_length(encrypted_payload) BETWEEN 1 AND 4194304),
  nonce bytea NOT NULL CHECK (octet_length(nonce) = 12),
  auth_tag bytea NOT NULL CHECK (octet_length(auth_tag) = 16),
  plaintext_bytes integer NOT NULL CHECK (plaintext_bytes BETWEEN 1 AND 4194304),
  plaintext_sha256 char(64) NOT NULL CHECK (plaintext_sha256 ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  CONSTRAINT dsr_export_expiration CHECK (
    expires_at > created_at AND expires_at <= created_at + INTERVAL '7 days'
  )
);
CREATE INDEX basubasa_dsr_export_expiry_idx ON public.basubasa_dsr_export_artifacts(expires_at);
REVOKE ALL ON public.basubasa_dsr_export_artifacts FROM PUBLIC;
-- Read for authenticated delivery only; NO INSERT/UPDATE/DELETE grant to app role.
DO $grants$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='socialapp') THEN
    GRANT SELECT ON public.basubasa_dsr_export_artifacts TO socialapp;
  END IF;
END $grants$;
COMMIT;
