-- SEC-05: verification binding, forward-only. No age attestation is created here.
-- Privileges must be separately reviewed before migration execution.
BEGIN;
SET LOCAL lock_timeout='3s';
ALTER TABLE public.accounts ADD COLUMN IF NOT EXISTS age_verified_dob date;
DO $sec05$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.accounts'::regclass
                 AND conname='accounts_age_verification_binding_sec05') THEN
    ALTER TABLE public.accounts ADD CONSTRAINT accounts_age_verification_binding_sec05 CHECK (
      age_verified_dob IS NULL OR (
        date_of_birth IS NOT NULL AND age_verified_dob=date_of_birth
        AND age_verified_at IS NOT NULL
        AND age_verification_method='trusted_manual_review_v1'
      )
    );
  END IF;
END $sec05$;
-- No GRANT or verifier endpoint. Ordinary account code cannot establish binding.
COMMIT;
