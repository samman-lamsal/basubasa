-- SEC-09 forward-only. REVIEW REQUIRED; not executed by this source batch.
-- Requires existing Story function: CREATE OR REPLACE preserves its owner/ACL.
BEGIN;
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
DO $preflight$
BEGIN
  IF to_regprocedure('public.basubasa_story_report_evidence_hold_v1()') IS NULL THEN
    RAISE EXCEPTION 'Existing Story hold function required';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_constraint
    WHERE contype='f' AND confrelid='public.basubasa_media_cleanup_holds'::regclass) THEN
    RAISE EXCEPTION 'Unexpected inbound hold FK requires review';
  END IF;
END;
$preflight$;
-- No CASCADE: unexpected dependencies must stop installation.
ALTER TABLE public.basubasa_media_cleanup_holds
 DROP CONSTRAINT basubasa_media_cleanup_holds_pkey,
 ADD PRIMARY KEY(media_id,reason);
CREATE OR REPLACE FUNCTION public.basubasa_story_report_evidence_hold_v1()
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
      ON CONFLICT (media_id,reason) DO UPDATE SET expires_at=NULL;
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

-- Recover independent claims suppressed by the previous single-media key.
-- Guards remain enabled. Already removed/unretainable evidence aborts migration.
INSERT INTO public.basubasa_media_cleanup_holds(media_id,reason,expires_at)
 SELECT DISTINCT media_id,'child_safety_investigation',NULL::timestamptz
 FROM public.basubasa_child_safety_reports
 WHERE media_id IS NOT NULL AND status IN ('urgent','reported','confirmed')
 ON CONFLICT(media_id,reason) DO UPDATE SET expires_at=NULL;
INSERT INTO public.basubasa_media_cleanup_holds(media_id,reason,expires_at)
 SELECT DISTINCT media_id,'basubasa_story_report',NULL::timestamptz
 FROM public.basubasa_story_reports
 WHERE media_id IS NOT NULL AND status IN ('pending','reviewing')
 ON CONFLICT(media_id,reason) DO UPDATE SET expires_at=NULL;
COMMIT;
