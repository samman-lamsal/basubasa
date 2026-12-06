-- Stage3G2C: enforce server-recorded video duration even for direct SQL inserts.
-- Installer applies this only to disposable socialapp_test, transactionally.
SET LOCAL lock_timeout='5s';
SET LOCAL statement_timeout='30s';
CREATE OR REPLACE FUNCTION public.basubasa_story_video_metadata_guard_v1()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public AS $body$
DECLARE m public.media_assets%ROWTYPE;
BEGIN
 SELECT * INTO m FROM public.media_assets WHERE id=NEW.media_id FOR UPDATE;
 IF NOT FOUND OR m.owner_account_id IS DISTINCT FROM NEW.account_id
    OR m.deleted_at IS NOT NULL OR m.status <> 'ready' OR m.storage_provider <> 'r2' THEN
   RAISE EXCEPTION 'Story media unavailable' USING ERRCODE='23514';
 END IF;
 IF NOT (
   (m.media_type='image' AND m.purpose='post' AND m.mime_type='image/webp'
      AND m.object_key = 'posts/images/' || m.id::text || '.webp'
      AND m.size_bytes BETWEEN 1 AND 10000000 AND NEW.duration_ms IS NULL)
   OR
   (m.media_type='video' AND m.purpose='story' AND m.mime_type='video/mp4'
      AND m.object_key = 'reels/videos/' || m.id::text || '.mp4'
      AND m.size_bytes BETWEEN 100 AND 26214400
      AND m.width = 720 AND m.height=1280 AND NEW.duration_ms BETWEEN 1 AND 30000
      AND EXISTS (SELECT 1 FROM public.story_video_uploads v
         WHERE v.media_id = m.id AND v.owner_account_id=NEW.account_id
           AND v.duration_ms=NEW.duration_ms AND v.width=m.width AND v.height=m.height))
 ) THEN
   RAISE EXCEPTION 'Story media type or server duration invalid' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END;
$body$;
