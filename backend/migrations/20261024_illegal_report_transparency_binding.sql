BEGIN;
SET LOCAL lock_timeout='3s';
-- General and illegal-content reports are distinct identities. Preserve old rows.
ALTER TABLE public.basubasa_moderation_transparency
 ADD COLUMN illegal_report_id uuid REFERENCES public.basubasa_illegal_content_reports(id) ON DELETE RESTRICT;
CREATE UNIQUE INDEX basubasa_transparency_illegal_final_unique
 ON public.basubasa_moderation_transparency(illegal_report_id)
 WHERE illegal_report_id IS NOT NULL AND decision_type IN ('content_removed','report_dismissed');
COMMIT;
