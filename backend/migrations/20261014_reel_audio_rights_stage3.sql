-- STAGING ONLY: Reel audio rights review and muted-rendition job foundation.
-- No automatic song identification, actual media replacement, or rights grant.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE public.basubasa_reel_audio_cases (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 reel_id uuid NOT NULL REFERENCES public.reels(id) ON DELETE RESTRICT,
 owner_account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE RESTRICT,
 source_video_media_id uuid NOT NULL REFERENCES public.media_assets(id) ON DELETE RESTRICT,
 opened_by_account_id uuid REFERENCES public.accounts(id) ON DELETE SET NULL,
 reviewed_by_account_id uuid REFERENCES public.accounts(id) ON DELETE SET NULL,
 basis varchar(25) NOT NULL CHECK (basis IN ('copyright_notice','license_revoked','owner_request')),
 reason varchar(2000) NOT NULL CHECK (length(btrim(reason)) BETWEEN 30 AND 2000),
 evidence_ref varchar(300) NOT NULL,
 status varchar(24) NOT NULL DEFAULT 'pending'
   CHECK (status IN ('pending','dismissed','mute_queued','rendered','muted','appeal_pending','appeal_rejected')),
 decision_note varchar(2000),
 -- Never populate until actual private rendition, approval and media-pointer switch.
 muted_video_media_id uuid UNIQUE REFERENCES public.media_assets(id) ON DELETE RESTRICT,
 decided_at timestamptz,
 muted_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CONSTRAINT audio_case_muted_guard CHECK (
  (status NOT IN ('muted','appeal_rejected') OR (muted_video_media_id IS NOT NULL AND muted_at IS NOT NULL))
 )
);
CREATE UNIQUE INDEX basubasa_reel_audio_one_open_case
 ON public.basubasa_reel_audio_cases(reel_id)
 WHERE status IN ('pending','mute_queued','rendered','muted','appeal_pending');
CREATE INDEX basubasa_reel_audio_queue ON public.basubasa_reel_audio_cases(status,created_at,id);
CREATE INDEX basubasa_reel_audio_owner ON public.basubasa_reel_audio_cases(owner_account_id,created_at DESC);

CREATE TABLE public.basubasa_reel_audio_appeals (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 case_id uuid NOT NULL UNIQUE REFERENCES public.basubasa_reel_audio_cases(id) ON DELETE RESTRICT,
 appellant_account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE RESTRICT,
 statement varchar(3000) NOT NULL CHECK(length(btrim(statement)) BETWEEN 30 AND 3000),
 signature varchar(160) NOT NULL,
 good_faith_attested boolean NOT NULL CHECK (good_faith_attested),
 status varchar(20) NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','rejected','escalated')),
 decided_by_account_id uuid REFERENCES public.accounts(id) ON DELETE SET NULL,
 decision_note varchar(2000),
 decided_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX basubasa_reel_audio_appeal_queue ON public.basubasa_reel_audio_appeals(status,created_at);

CREATE TABLE public.basubasa_reel_audio_events (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 case_id uuid NOT NULL REFERENCES public.basubasa_reel_audio_cases(id) ON DELETE RESTRICT,
 actor_account_id uuid REFERENCES public.accounts(id) ON DELETE SET NULL,
 action varchar(30) NOT NULL CHECK(action IN ('opened','dismissed','mute_queued','appealed','rendered','muted','appeal_rejected','appeal_escalated')),
 note varchar(2000),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX basubasa_reel_audio_events_case ON public.basubasa_reel_audio_events(case_id,created_at,id);

-- Retain original audio evidence while a dispute/appeal is in progress.
CREATE FUNCTION public.basubasa_reel_audio_cleanup_guard_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog, public AS $fn$
BEGIN
 IF NEW.state IN ('tombstoned','retry','complete') AND
    (TG_OP='INSERT' OR OLD.state IS DISTINCT FROM NEW.state) AND
    EXISTS (SELECT 1 FROM public.basubasa_reel_audio_cases c
      WHERE c.source_video_media_id=NEW.media_id AND
        c.status IN ('pending','mute_queued','rendered','muted','appeal_pending')) THEN
  RAISE EXCEPTION 'Audio rights case evidence hold blocks media cleanup'
    USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END;
$fn$;
REVOKE ALL ON FUNCTION public.basubasa_reel_audio_cleanup_guard_v1() FROM PUBLIC;
CREATE TRIGGER basubasa_reel_audio_cleanup_guard_v1
 BEFORE INSERT OR UPDATE OF state ON public.basubasa_media_cleanup_queue
 FOR EACH ROW EXECUTE FUNCTION public.basubasa_reel_audio_cleanup_guard_v1();

DO $grants$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='socialapp') THEN
  GRANT SELECT,INSERT,UPDATE ON public.basubasa_reel_audio_cases TO socialapp;
  GRANT SELECT,INSERT,UPDATE ON public.basubasa_reel_audio_appeals TO socialapp;
  GRANT SELECT,INSERT ON public.basubasa_reel_audio_events TO socialapp;
  GRANT USAGE,SELECT ON SEQUENCE public.basubasa_reel_audio_events_id_seq TO socialapp;
 END IF;
END $grants$;
COMMIT;
