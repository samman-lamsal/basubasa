-- Stage3G1 / disposable socialapp_test only. TRANSACTION REQUIRED.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
ALTER TABLE public.media_assets DROP CONSTRAINT media_assets_purpose_check;
ALTER TABLE public.media_assets ADD CONSTRAINT media_assets_purpose_check
  CHECK (purpose IN ('post','avatar','reel','story'));
ALTER TABLE public.stories ADD COLUMN duration_ms integer;
ALTER TABLE public.stories ADD CONSTRAINT stories_video_duration_check
  CHECK (duration_ms IS NULL OR duration_ms BETWEEN 1 AND 30000);
-- A separate DB trigger checks MIME, key, size and duration, even if an API route is bypassed.
CREATE FUNCTION public.basubasa_story_video_metadata_guard_v1()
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
      AND m.size_bytes BETWEEN 1 AND 50000000 AND NEW.duration_ms BETWEEN 1 AND 30000)
 ) THEN
   RAISE EXCEPTION 'Story media type or duration invalid' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END;
$body$;
REVOKE ALL ON FUNCTION public.basubasa_story_video_metadata_guard_v1() FROM PUBLIC;
CREATE TRIGGER basubasa_story_video_metadata_guard_v1
BEFORE INSERT OR UPDATE OF media_id,account_id,duration_ms ON public.stories
FOR EACH ROW EXECUTE FUNCTION public.basubasa_story_video_metadata_guard_v1();
-- Reserve purpose='story' media exclusively for Stories, including BEFORE
-- a Story row exists (pending video moderation/upload). No other route may
-- publish that asset as a Reel, Post or avatar.
CREATE FUNCTION public.basubasa_story_purpose_exclusive_v1()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public AS $body$
DECLARE candidate uuid;
BEGIN
 IF TG_TABLE_NAME = 'reels' THEN
   FOR candidate IN
     SELECT DISTINCT id FROM unnest(ARRAY[NEW.video_media_id,NEW.thumbnail_media_id]) AS x(id)
      WHERE id IS NOT NULL ORDER BY id
   LOOP
     PERFORM 1 FROM public.media_assets m WHERE m.id=candidate FOR UPDATE OF m;
     IF EXISTS(SELECT 1 FROM public.media_assets m WHERE m.id=candidate AND m.purpose='story') THEN
       RAISE EXCEPTION 'Reserved Story media cannot be attached to a Reel' USING ERRCODE='23514';
     END IF;
   END LOOP;
 ELSIF TG_TABLE_NAME = 'posts' THEN
   candidate := NEW.media_id;
 ELSIF TG_TABLE_NAME = 'normal_profiles' THEN
   candidate := NEW.avatar_media_id;
 END IF;
 IF TG_TABLE_NAME <> 'reels' AND candidate IS NOT NULL THEN
   PERFORM 1 FROM public.media_assets m WHERE m.id=candidate FOR UPDATE OF m;
   IF EXISTS(SELECT 1 FROM public.media_assets m WHERE m.id=candidate AND m.purpose='story') THEN
     RAISE EXCEPTION 'Reserved Story media cannot be republished' USING ERRCODE='23514';
   END IF;
 END IF;
 RETURN NEW;
END;
$body$;
REVOKE ALL ON FUNCTION public.basubasa_story_purpose_exclusive_v1() FROM PUBLIC;
CREATE TRIGGER basubasa_story_purpose_exclusive_posts_v1
BEFORE INSERT OR UPDATE OF media_id ON public.posts
FOR EACH ROW EXECUTE FUNCTION public.basubasa_story_purpose_exclusive_v1();
CREATE TRIGGER basubasa_story_purpose_exclusive_reels_v1
BEFORE INSERT OR UPDATE OF video_media_id, thumbnail_media_id ON public.reels
FOR EACH ROW EXECUTE FUNCTION public.basubasa_story_purpose_exclusive_v1();
CREATE TRIGGER basubasa_story_purpose_exclusive_avatars_v1
BEFORE INSERT OR UPDATE OF avatar_media_id ON public.normal_profiles
FOR EACH ROW EXECUTE FUNCTION public.basubasa_story_purpose_exclusive_v1();
