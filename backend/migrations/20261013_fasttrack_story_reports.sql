-- WSL disposable database ONLY until separately authorized for production.
-- Independent Story-report queue leaves existing Post/Reel report schema unchanged.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE public.basubasa_story_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reporter_account_id uuid REFERENCES public.accounts(id) ON DELETE SET NULL,
  story_id uuid REFERENCES public.stories(id) ON DELETE SET NULL,
  story_id_snapshot uuid NOT NULL,
  media_id uuid REFERENCES public.media_assets(id) ON DELETE RESTRICT,
  owner_account_id uuid REFERENCES public.accounts(id) ON DELETE SET NULL,
  highlight_id uuid REFERENCES public.story_highlights(id) ON DELETE SET NULL,
  reason varchar(40) NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 40),
  details varchar(2000),
  status varchar(16) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','reviewing','dismissed','resolved')),
  reviewed_by_account_id uuid REFERENCES public.accounts(id) ON DELETE SET NULL,
  reviewed_at timestamptz,
  note varchar(2000),
  action_taken varchar(32),
  closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT basubasa_story_report_review_state CHECK (
    (status = 'pending' AND reviewed_at IS NULL AND closed_at IS NULL)
    OR (status = 'reviewing' AND reviewed_at IS NOT NULL AND closed_at IS NULL)
    OR (status IN ('dismissed','resolved') AND closed_at IS NOT NULL)
  )
);

-- Atomic duplicate protection across concurrent requests, regardless of Highlight context.
CREATE UNIQUE INDEX basubasa_story_reports_active_unique
ON public.basubasa_story_reports(reporter_account_id, story_id_snapshot)
WHERE status IN ('pending','reviewing') AND reporter_account_id IS NOT NULL;
CREATE INDEX basubasa_story_reports_moderation_idx
ON public.basubasa_story_reports(status, created_at DESC, id DESC);
CREATE INDEX basubasa_story_reports_media_idx
ON public.basubasa_story_reports(media_id) WHERE media_id IS NOT NULL;

CREATE TABLE public.basubasa_story_report_events (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 report_id uuid NOT NULL REFERENCES public.basubasa_story_reports(id) ON DELETE CASCADE,
 moderator_account_id uuid REFERENCES public.accounts(id) ON DELETE SET NULL,
 action varchar(24) NOT NULL CHECK(action IN ('claim','dismiss','remove')),
 note varchar(2000),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX basubasa_story_report_events_by_report_idx
ON public.basubasa_story_report_events(report_id, created_at DESC);

-- Preserve media while the report is pending/reviewing. Existing cleanup workers
-- already protect any unexpired basubasa_media_cleanup_holds entry. A reason-specific
-- hold is removed when the last open report on the media closes.
-- SECURITY DEFINER avoids broad DELETE/UPDATE rights to general cleanup holds.
CREATE FUNCTION public.basubasa_story_report_evidence_hold_v1()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public AS $body$
DECLARE item uuid;
BEGIN
  item := CASE WHEN TG_OP = 'DELETE' THEN OLD.media_id ELSE NEW.media_id END;
  IF item IS NULL THEN RETURN COALESCE(NEW,OLD); END IF;
  PERFORM 1 FROM public.media_assets WHERE id=item FOR UPDATE;
  IF TG_OP = 'INSERT' THEN
    -- Prevent reports from reviving objects that have already reached deletion.
    IF EXISTS (SELECT 1 FROM public.basubasa_media_cleanup_queue q
      WHERE q.media_id=item AND q.state IN ('tombstoned','retry','complete')) THEN
      RAISE EXCEPTION 'Reported media already in cleanup' USING ERRCODE='23514';
    END IF;
    INSERT INTO public.basubasa_media_cleanup_holds(media_id,reason,expires_at)
      VALUES(item,'basubasa_story_report',NULL)
      ON CONFLICT (media_id) DO NOTHING;
  ELSE
    -- Never remove holds created manually or for other reasons.
    IF NOT EXISTS (
      SELECT 1 FROM public.basubasa_story_reports r
      WHERE r.media_id=item AND r.status IN ('pending','reviewing')
    ) THEN
      DELETE FROM public.basubasa_media_cleanup_holds h
       WHERE h.media_id=item AND h.reason='basubasa_story_report';
    END IF;
  END IF;
  RETURN COALESCE(NEW,OLD);
END;
$body$;
REVOKE ALL ON FUNCTION public.basubasa_story_report_evidence_hold_v1() FROM PUBLIC;
CREATE TRIGGER basubasa_story_report_hold_insert
AFTER INSERT ON public.basubasa_story_reports
FOR EACH ROW EXECUTE FUNCTION public.basubasa_story_report_evidence_hold_v1();
CREATE TRIGGER basubasa_story_report_hold_close
AFTER UPDATE OF status ON public.basubasa_story_reports
FOR EACH ROW WHEN (NEW.status IN ('dismissed','resolved'))
EXECUTE FUNCTION public.basubasa_story_report_evidence_hold_v1();
CREATE TRIGGER basubasa_story_report_hold_delete
AFTER DELETE ON public.basubasa_story_reports
FOR EACH ROW EXECUTE FUNCTION public.basubasa_story_report_evidence_hold_v1();

DO $g$ BEGIN
 IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='socialapp') THEN
   GRANT SELECT, INSERT, UPDATE ON public.basubasa_story_reports TO socialapp;
   GRANT SELECT, INSERT ON public.basubasa_story_report_events TO socialapp;
 END IF;
END $g$;
