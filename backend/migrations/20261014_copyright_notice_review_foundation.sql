-- WSL STAGING ONLY. Copyright notice/appeal queue for POSTS and REELS.
-- This does not replace legally required external notices/counter-notices,
-- jurisdiction-specific procedures, or disclosure to relevant parties.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE public.basubasa_copyright_cases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  claimant_account_id uuid REFERENCES public.accounts(id) ON DELETE SET NULL,
  claimant_email_snapshot varchar(320) NOT NULL,
  claimant_legal_name varchar(160) NOT NULL,
  target_type varchar(12) NOT NULL CHECK (target_type IN ('post','reel')),
  target_id uuid NOT NULL,
  owner_account_id uuid REFERENCES public.accounts(id) ON DELETE SET NULL,
  media_id uuid REFERENCES public.media_assets(id) ON DELETE RESTRICT,
  secondary_media_id uuid REFERENCES public.media_assets(id) ON DELETE RESTRICT,
  work_description varchar(2000) NOT NULL CHECK (length(btrim(work_description)) BETWEEN 20 AND 2000),
  rights_explanation varchar(3000) NOT NULL CHECK (length(btrim(rights_explanation)) BETWEEN 30 AND 3000),
  evidence_url varchar(512),
  claimant_signature varchar(160) NOT NULL,
  good_faith_attested boolean NOT NULL CHECK(good_faith_attested),
  accuracy_attested boolean NOT NULL CHECK(accuracy_attested),
  status varchar(20) NOT NULL DEFAULT 'pending'
    CHECK(status IN ('pending','reviewing','dismissed','removed')),
  reviewed_by_account_id uuid REFERENCES public.accounts(id) ON DELETE SET NULL,
  reviewed_at timestamptz,
  decision_note varchar(2000),
  closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT basubasa_copyright_case_state CHECK (
    (status='pending' AND reviewed_at IS NULL AND closed_at IS NULL)
    OR (status='reviewing' AND reviewed_at IS NOT NULL AND closed_at IS NULL)
    OR (status IN ('dismissed','removed') AND closed_at IS NOT NULL)
  )
);
CREATE UNIQUE INDEX basubasa_copyright_active_duplicate
  ON public.basubasa_copyright_cases(claimant_account_id,target_type,target_id)
  WHERE claimant_account_id IS NOT NULL AND status IN ('pending','reviewing','removed');
CREATE INDEX basubasa_copyright_queue_idx
  ON public.basubasa_copyright_cases(status,created_at DESC,id DESC);
CREATE INDEX basubasa_copyright_claimant_idx
  ON public.basubasa_copyright_cases(claimant_account_id,created_at DESC);
CREATE INDEX basubasa_copyright_owner_idx
  ON public.basubasa_copyright_cases(owner_account_id,created_at DESC);
CREATE INDEX basubasa_copyright_target_idx
  ON public.basubasa_copyright_cases(target_type,target_id);

CREATE TABLE public.basubasa_copyright_appeals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  case_id uuid NOT NULL UNIQUE REFERENCES public.basubasa_copyright_cases(id) ON DELETE RESTRICT,
  appellant_account_id uuid REFERENCES public.accounts(id) ON DELETE SET NULL,
  statement varchar(3000) NOT NULL CHECK(length(btrim(statement)) BETWEEN 30 AND 3000),
  signature varchar(160) NOT NULL,
  good_faith_attested boolean NOT NULL CHECK(good_faith_attested),
  status varchar(20) NOT NULL DEFAULT 'pending'
    CHECK(status IN ('pending','rejected','escalated')),
  decided_by_account_id uuid REFERENCES public.accounts(id) ON DELETE SET NULL,
  decision_note varchar(2000),
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT basubasa_copyright_appeal_state CHECK(
    (status='pending' AND decided_at IS NULL) OR
    (status IN ('rejected','escalated') AND decided_at IS NOT NULL)
  )
);
CREATE INDEX basubasa_copyright_appeal_queue_idx
  ON public.basubasa_copyright_appeals(status,created_at DESC,id DESC);

CREATE TABLE public.basubasa_copyright_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  case_id uuid NOT NULL REFERENCES public.basubasa_copyright_cases(id) ON DELETE RESTRICT,
  appeal_id uuid REFERENCES public.basubasa_copyright_appeals(id) ON DELETE RESTRICT,
  actor_account_id uuid REFERENCES public.accounts(id) ON DELETE SET NULL,
  action varchar(32) NOT NULL CHECK(action IN
    ('notice_submitted','claim','dismiss','remove','appeal_submitted','appeal_rejected','appeal_escalated')),
  note varchar(2000),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX basubasa_copyright_events_case_idx
  ON public.basubasa_copyright_events(case_id,created_at,id);

-- Preserve attached evidence. Cleanup worker transitions are blocked while
-- an open or removed case references the media. Claims need human closure
-- and an explicit legal retention policy before enabling this feature.
CREATE FUNCTION public.basubasa_copyright_cleanup_guard_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public AS $fn$
BEGIN
  IF NEW.state IN ('tombstoned','retry','complete') AND
     (TG_OP='INSERT' OR OLD.state IS DISTINCT FROM NEW.state) AND
     EXISTS (SELECT 1 FROM public.basubasa_copyright_cases c
       WHERE (c.media_id=NEW.media_id OR c.secondary_media_id=NEW.media_id)
         AND c.status IN ('pending','reviewing','removed')) THEN
    RAISE EXCEPTION 'Copyright case legal evidence hold blocks media cleanup'
      USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$fn$;
REVOKE ALL ON FUNCTION public.basubasa_copyright_cleanup_guard_v1() FROM PUBLIC;
CREATE TRIGGER basubasa_copyright_cleanup_guard_v1
  BEFORE INSERT OR UPDATE OF state ON public.basubasa_media_cleanup_queue
  FOR EACH ROW EXECUTE FUNCTION public.basubasa_copyright_cleanup_guard_v1();

-- DB role should not get DELETE permissions on legal records.
DO $g$ BEGIN
 IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='socialapp') THEN
   GRANT SELECT,INSERT,UPDATE ON public.basubasa_copyright_cases TO socialapp;
   GRANT SELECT,INSERT,UPDATE ON public.basubasa_copyright_appeals TO socialapp;
   GRANT SELECT,INSERT ON public.basubasa_copyright_events TO socialapp;
   GRANT USAGE,SELECT ON SEQUENCE public.basubasa_copyright_events_id_seq TO socialapp;
 END IF;
END $g$;
COMMIT;
