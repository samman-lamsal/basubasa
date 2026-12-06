-- Basubasa: International legal, GDPR/DSA, child-safety, ad-safety foundation.
-- This migration adds tables for data-subject requests, consent records,
-- DSA transparency logs, age/minor protections, and ad eligibility controls.
-- It does NOT certify legal compliance; jurisdiction-specific legal review required.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

-- ============================================================================
-- 1. GDPR / DATA SUBJECT REQUESTS
-- ============================================================================

-- Tracks data access, export, correction, and deletion requests (GDPR Art 15-20).
-- Separate from the account self-deletion flow in auth routes.
CREATE TABLE IF NOT EXISTS public.basubasa_data_subject_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  request_type varchar(24) NOT NULL CHECK (request_type IN (
    'access',       -- Art 15: Right of access
    'portability',  -- Art 20: Data portability (machine-readable export)
    'rectification', -- Art 16: Right to rectification
    'erasure',       -- Art 17: Right to erasure (extends account deletion)
    'restriction',   -- Art 18: Right to restriction of processing
    'objection'      -- Art 21: Right to object
  )),
  status varchar(20) NOT NULL DEFAULT 'pending' CHECK (status IN (
    'pending', 'processing', 'completed', 'denied', 'expired'
  )),
  -- Machine-readable description of what was requested
  scope_description varchar(2000),
  -- Decision note for denials (must explain legal basis)
  decision_note varchar(2000),
  -- Where the export file is stored (private, time-limited)
  export_reference varchar(500),
  -- Regulatory deadline: 30 days from submission per GDPR
  deadline_at timestamptz NOT NULL DEFAULT clock_timestamp() + INTERVAL '30 days',
  processed_by_account_id uuid REFERENCES public.accounts(id) ON DELETE SET NULL,
  processed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT dsr_state_check CHECK (
    (status = 'pending' AND processed_at IS NULL)
    OR (status = 'processing' AND processed_at IS NULL)
    OR (status IN ('completed','denied','expired') AND processed_at IS NOT NULL)
  )
);
CREATE INDEX IF NOT EXISTS basubasa_dsr_account_idx
  ON public.basubasa_data_subject_requests(account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS basubasa_dsr_status_idx
  ON public.basubasa_data_subject_requests(status, deadline_at);

-- ============================================================================
-- 2. CONSENT RECORDS
-- ============================================================================

-- Immutable log of consent grants and withdrawals (GDPR Art 7).
-- consent_purpose examples: 'terms_of_service', 'data_processing',
-- 'marketing_email', 'analytics', 'third_party_sharing'
CREATE TABLE IF NOT EXISTS public.basubasa_consent_records (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  consent_purpose varchar(60) NOT NULL,
  consent_version varchar(30) NOT NULL,
  action varchar(12) NOT NULL CHECK (action IN ('granted', 'withdrawn')),
  -- Proof of how consent was obtained
  method varchar(30) NOT NULL CHECK (method IN (
    'registration', 'settings_toggle', 'explicit_prompt', 'api', 'migration'
  )),
  ip_address inet,
  user_agent_hash varchar(64), -- SHA-256 of user-agent, not raw
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS basubasa_consent_account_idx
  ON public.basubasa_consent_records(account_id, consent_purpose, created_at DESC);
-- Never allow DELETE on consent records; they are immutable audit trail.

-- ============================================================================
-- 3. DATA RETENTION POLICIES
-- ============================================================================

-- Configurable retention windows. Enforced by scheduled cleanup workers.
CREATE TABLE IF NOT EXISTS public.basubasa_retention_policies (
  id serial PRIMARY KEY,
  data_category varchar(60) NOT NULL UNIQUE,
  retention_days integer NOT NULL CHECK (retention_days > 0),
  description varchar(500),
  legal_basis varchar(200),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- Seed default retention policies
INSERT INTO public.basubasa_retention_policies (data_category, retention_days, description, legal_basis) VALUES
  ('session_tokens', 90, 'Login sessions and refresh tokens', 'Legitimate interest - security'),
  ('email_verification_tokens', 7, 'Email verification tokens', 'Contract performance'),
  ('password_reset_tokens', 1, 'Password reset tokens', 'Contract performance'),
  ('moderation_actions', 2190, 'Moderation audit trail (6 years)', 'Legal obligation - record keeping'),
  ('reports', 2190, 'User reports and evidence', 'Legal obligation - DSA compliance'),
  ('copyright_cases', 2190, 'Copyright notices and appeals', 'Legal obligation - copyright law'),
  ('account_deletion_grace', 30, 'Soft-delete grace period', 'Contract performance'),
  ('access_logs', 365, 'API access logs', 'Legitimate interest - security'),
  ('notification_history', 180, 'User notifications', 'Contract performance'),
  ('expired_stories', 1, 'Expired story content', 'Contract performance - ephemeral content')
ON CONFLICT (data_category) DO NOTHING;

-- ============================================================================
-- 4. DSA TRANSPARENCY / MODERATION DECISIONS
-- ============================================================================

-- EU Digital Services Act requires transparent moderation decisions.
-- Links to existing moderation_actions and reports tables.
CREATE TABLE IF NOT EXISTS public.basubasa_moderation_transparency (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  report_id uuid REFERENCES public.reports(id) ON DELETE RESTRICT,
  moderation_action_id uuid, -- references moderation_actions but may be NULL for proactive
  -- The kind of decision
  decision_type varchar(30) NOT NULL CHECK (decision_type IN (
    'content_removed', 'content_restricted', 'content_labeled',
    'account_suspended', 'account_warned',
    'report_dismissed', 'report_upheld',
    'appeal_upheld', 'appeal_rejected'
  )),
  -- Legal basis for the decision
  legal_basis varchar(60) NOT NULL CHECK (legal_basis IN (
    'terms_of_service', 'illegal_content', 'copyright_violation',
    'child_safety', 'fraud', 'hate_speech', 'harassment',
    'misinformation', 'privacy_violation', 'other'
  )),
  -- Human-readable explanation (required by DSA)
  explanation varchar(4000) NOT NULL CHECK (length(btrim(explanation)) >= 20),
  -- Whether automated detection was involved
  automated_detection boolean NOT NULL DEFAULT false,
  -- Content type and ID affected
  affected_content_type varchar(20) NOT NULL CHECK (affected_content_type IN (
    'post', 'comment', 'reel', 'reel_comment', 'story', 'account', 'media'
  )),
  affected_content_id uuid NOT NULL,
  affected_account_id uuid REFERENCES public.accounts(id) ON DELETE SET NULL,
  -- Appeal info
  appeal_available boolean NOT NULL DEFAULT true,
  appeal_deadline_at timestamptz,
  appeal_submitted boolean NOT NULL DEFAULT false,
  -- Reviewer
  decided_by_account_id uuid REFERENCES public.accounts(id) ON DELETE SET NULL,
  decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS basubasa_transparency_account_idx
  ON public.basubasa_moderation_transparency(affected_account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS basubasa_transparency_type_idx
  ON public.basubasa_moderation_transparency(decision_type, created_at DESC);
CREATE INDEX IF NOT EXISTS basubasa_transparency_report_idx
  ON public.basubasa_moderation_transparency(report_id) WHERE report_id IS NOT NULL;

-- ============================================================================
-- 5. ILLEGAL CONTENT REPORTING (DSA Art 16)
-- ============================================================================

-- Separate from general reports: specifically for illegal content with
-- legally required metadata and escalation paths.
CREATE TABLE IF NOT EXISTS public.basubasa_illegal_content_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reporter_account_id uuid REFERENCES public.accounts(id) ON DELETE SET NULL,
  -- Non-authenticated reporters can submit (DSA requirement)
  reporter_email varchar(320),
  reporter_name varchar(200),
  -- Target content
  target_type varchar(20) NOT NULL CHECK (target_type IN (
    'post', 'comment', 'reel', 'reel_comment', 'story', 'profile'
  )),
  target_id uuid NOT NULL,
  -- Legal classification
  illegality_category varchar(40) NOT NULL CHECK (illegality_category IN (
    'child_exploitation', 'terrorism', 'hate_speech', 'fraud',
    'counterfeit', 'privacy_violation', 'defamation',
    'intellectual_property', 'other_illegal'
  )),
  -- Detailed explanation
  explanation varchar(4000) NOT NULL CHECK (length(btrim(explanation)) >= 20),
  -- Legal reference (which law is violated)
  legal_reference varchar(500),
  -- Processing
  status varchar(20) NOT NULL DEFAULT 'received' CHECK (status IN (
    'received', 'reviewing', 'actioned', 'dismissed',
    'escalated_authority', 'urgent_escalated'
  )),
  decision_note varchar(4000),
  -- Escalation
  escalated_to varchar(100), -- e.g., 'law_enforcement', 'ncmec', 'eu_authority'
  escalated_at timestamptz,
  -- Processing
  processed_by_account_id uuid REFERENCES public.accounts(id) ON DELETE SET NULL,
  processed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT illegal_report_state CHECK (
    (status IN ('received','reviewing') AND processed_at IS NULL)
    OR (status IN ('actioned','dismissed','escalated_authority','urgent_escalated')
        AND processed_at IS NOT NULL)
  )
);
CREATE INDEX IF NOT EXISTS basubasa_illegal_reports_status_idx
  ON public.basubasa_illegal_content_reports(status, created_at);
CREATE INDEX IF NOT EXISTS basubasa_illegal_reports_urgency_idx
  ON public.basubasa_illegal_content_reports(illegality_category, status)
  WHERE illegality_category IN ('child_exploitation', 'terrorism');

-- ============================================================================
-- 6. CHILD SAFETY / AGE CONTROLS
-- ============================================================================

-- Age attestation: not full verification but declared age for policy enforcement.
-- Actual age verification (photo ID, third-party check) is an external process.
ALTER TABLE public.accounts
  ADD COLUMN IF NOT EXISTS date_of_birth date,
  ADD COLUMN IF NOT EXISTS age_verified_at timestamptz,
  ADD COLUMN IF NOT EXISTS age_verification_method varchar(30),
  ADD COLUMN IF NOT EXISTS parental_consent_at timestamptz,
  ADD COLUMN IF NOT EXISTS is_minor boolean;

-- Child safety incident tracking and NCMEC/authority reporting
CREATE TABLE IF NOT EXISTS public.basubasa_child_safety_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- The report that triggered this
  source_report_id uuid REFERENCES public.basubasa_illegal_content_reports(id) ON DELETE RESTRICT,
  -- Or from internal detection
  detected_by varchar(30) CHECK (detected_by IN (
    'user_report', 'automated_scan', 'moderator_review', 'external_tip'
  )),
  -- Target account (the one hosting/uploading the content)
  target_account_id uuid REFERENCES public.accounts(id) ON DELETE SET NULL,
  -- Content references
  content_type varchar(20) NOT NULL,
  content_id uuid NOT NULL,
  media_id uuid REFERENCES public.media_assets(id) ON DELETE RESTRICT,
  -- CyberTipline / authority report tracking
  external_report_id varchar(100),
  external_authority varchar(100),
  reported_to_authority_at timestamptz,
  -- Status
  status varchar(20) NOT NULL DEFAULT 'urgent' CHECK (status IN (
    'urgent', 'reported', 'confirmed', 'resolved'
  )),
  -- Evidence preservation reference (never delete)
  evidence_preserved_ref varchar(500),
  processed_by_account_id uuid REFERENCES public.accounts(id) ON DELETE SET NULL,
  notes varchar(4000),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS basubasa_child_safety_urgent_idx
  ON public.basubasa_child_safety_reports(status, created_at)
  WHERE status IN ('urgent', 'reported');

-- ============================================================================
-- 7. AD SAFETY / BRAND SAFETY / MONETIZATION ELIGIBILITY
-- ============================================================================

-- Content-level ad eligibility flags
CREATE TABLE IF NOT EXISTS public.basubasa_ad_eligibility (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Content reference (one of these is set)
  post_id uuid UNIQUE REFERENCES public.posts(id) ON DELETE CASCADE,
  reel_id uuid UNIQUE REFERENCES public.reels(id) ON DELETE CASCADE,
  -- Eligibility assessment
  eligible boolean NOT NULL DEFAULT true,
  -- Why ineligible
  ineligibility_reason varchar(40) CHECK (ineligibility_reason IS NULL OR ineligibility_reason IN (
    'violence', 'adult_content', 'hate_speech', 'drugs',
    'copyright_dispute', 'spam', 'misinformation', 'self_harm',
    'sensitive_topic', 'low_quality', 'account_restricted',
    'manual_review', 'minor_account'
  )),
  -- Assessment method
  assessed_by varchar(20) NOT NULL CHECK (assessed_by IN (
    'automated', 'moderator', 'system_rule', 'appeal'
  )),
  assessed_by_account_id uuid REFERENCES public.accounts(id) ON DELETE SET NULL,
  assessed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- Check constraint: must be exactly one content type
  CONSTRAINT ad_eligibility_one_content CHECK (
    (post_id IS NOT NULL)::int + (reel_id IS NOT NULL)::int = 1
  ),
  -- If ineligible, must have a reason
  CONSTRAINT ad_eligibility_reason_check CHECK (
    eligible OR ineligibility_reason IS NOT NULL
  )
);

-- Account-level monetization eligibility
CREATE TABLE IF NOT EXISTS public.basubasa_account_monetization (
  account_id uuid PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  monetization_enabled boolean NOT NULL DEFAULT false,
  -- Eligibility criteria
  meets_follower_threshold boolean NOT NULL DEFAULT false,
  meets_content_threshold boolean NOT NULL DEFAULT false,
  no_active_strikes boolean NOT NULL DEFAULT true,
  account_age_eligible boolean NOT NULL DEFAULT false,
  -- For minors: monetization requires parental consent
  parental_consent_required boolean NOT NULL DEFAULT false,
  parental_consent_given boolean NOT NULL DEFAULT false,
  -- Repeat infringer tracking (copyright strikes)
  copyright_strikes integer NOT NULL DEFAULT 0 CHECK (copyright_strikes >= 0),
  copyright_strike_limit integer NOT NULL DEFAULT 3,
  -- Status
  status varchar(20) NOT NULL DEFAULT 'ineligible' CHECK (status IN (
    'ineligible', 'eligible', 'active', 'suspended', 'banned'
  )),
  reviewed_at timestamptz,
  reviewed_by_account_id uuid REFERENCES public.accounts(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- ============================================================================
-- 8. REPEAT INFRINGER TRACKING (Copyright)
-- ============================================================================

-- Track copyright strikes for repeat-infringer enforcement
-- Links to existing basubasa_copyright_cases
CREATE TABLE IF NOT EXISTS public.basubasa_copyright_strikes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  case_id uuid NOT NULL UNIQUE REFERENCES public.basubasa_copyright_cases(id) ON DELETE RESTRICT,
  -- Strike can be active, expired (time-based), or reversed (appeal/error)
  status varchar(16) NOT NULL DEFAULT 'active' CHECK (status IN (
    'active', 'expired', 'reversed'
  )),
  expires_at timestamptz NOT NULL DEFAULT clock_timestamp() + INTERVAL '12 months',
  reversed_at timestamptz,
  reversed_reason varchar(500),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS basubasa_copyright_strikes_account_idx
  ON public.basubasa_copyright_strikes(account_id, status)
  WHERE status = 'active';

-- ============================================================================
-- 9. REGULATORY CONTACT / DESIGNATED REPRESENTATIVE
-- ============================================================================

-- Store platform contact info and designated representatives per jurisdiction.
-- Used by /api/legal/contacts endpoint.
CREATE TABLE IF NOT EXISTS public.basubasa_regulatory_contacts (
  id serial PRIMARY KEY,
  jurisdiction varchar(60) NOT NULL UNIQUE, -- e.g., 'EU', 'US', 'IN', 'global'
  contact_type varchar(30) NOT NULL CHECK (contact_type IN (
    'dpo', 'dsa_representative', 'legal', 'law_enforcement', 'general'
  )),
  contact_name varchar(200) NOT NULL,
  contact_email varchar(320) NOT NULL,
  contact_address varchar(500),
  contact_phone varchar(40),
  effective_from timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- ============================================================================
-- GRANTS
-- ============================================================================
DO $grants$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'socialapp') THEN
    -- GDPR tables
    GRANT SELECT, INSERT, UPDATE ON public.basubasa_data_subject_requests TO socialapp;
    GRANT SELECT, INSERT ON public.basubasa_consent_records TO socialapp;
    GRANT USAGE, SELECT ON SEQUENCE public.basubasa_consent_records_id_seq TO socialapp;
    GRANT SELECT ON public.basubasa_retention_policies TO socialapp;
    -- DSA tables
    GRANT SELECT, INSERT ON public.basubasa_moderation_transparency TO socialapp;
    GRANT SELECT, INSERT, UPDATE ON public.basubasa_illegal_content_reports TO socialapp;
    -- Child safety
    GRANT SELECT, INSERT, UPDATE ON public.basubasa_child_safety_reports TO socialapp;
    -- Ad safety
    GRANT SELECT, INSERT, UPDATE ON public.basubasa_ad_eligibility TO socialapp;
    GRANT SELECT, INSERT, UPDATE ON public.basubasa_account_monetization TO socialapp;
    -- Copyright strikes
    GRANT SELECT, INSERT, UPDATE ON public.basubasa_copyright_strikes TO socialapp;
    -- Regulatory contacts (read-only for app)
    GRANT SELECT ON public.basubasa_regulatory_contacts TO socialapp;
    -- Sequences
    GRANT USAGE, SELECT ON SEQUENCE public.basubasa_retention_policies_id_seq TO socialapp;
    GRANT USAGE, SELECT ON SEQUENCE public.basubasa_regulatory_contacts_id_seq TO socialapp;
  END IF;
END $grants$;

COMMIT;
