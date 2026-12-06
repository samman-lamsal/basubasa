-- Rollback: International legal foundation tables and columns
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DROP TABLE IF EXISTS public.basubasa_regulatory_contacts CASCADE;
DROP TABLE IF EXISTS public.basubasa_copyright_strikes CASCADE;
DROP TABLE IF EXISTS public.basubasa_account_monetization CASCADE;
DROP TABLE IF EXISTS public.basubasa_ad_eligibility CASCADE;
DROP TABLE IF EXISTS public.basubasa_child_safety_reports CASCADE;
DROP TABLE IF EXISTS public.basubasa_illegal_content_reports CASCADE;
DROP TABLE IF EXISTS public.basubasa_moderation_transparency CASCADE;
DROP TABLE IF EXISTS public.basubasa_retention_policies CASCADE;
DROP TABLE IF EXISTS public.basubasa_consent_records CASCADE;
DROP TABLE IF EXISTS public.basubasa_data_subject_requests CASCADE;

ALTER TABLE public.accounts
  DROP COLUMN IF EXISTS date_of_birth,
  DROP COLUMN IF EXISTS is_minor,
  DROP COLUMN IF EXISTS age_verified_at,
  DROP COLUMN IF EXISTS dsa_trusted_flagger;

COMMIT;
