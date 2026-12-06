-- Basubasa Stage 3C (WSL-only): prevent Story media being republished
-- through a Post/Reel/avatar, and protect in-use Story media from
-- cleanup QUEUE tombstone/complete transitions.
-- This migration is deliberately not a physical-deletion worker.
-- Run transactionally against socialapp_test via the guarded installer.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Upgrade the pre-existing attachment lock from SHARE to UPDATE so a
-- concurrent Post, Reel, avatar, and Story cannot each hold SHARE and
-- deadlock while trying to upgrade their lock to exclusive.
CREATE OR REPLACE FUNCTION public.basubasa_cleanup_assert_attachable_v1(p_media_id UUID)
RETURNS VOID LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public AS $body$
BEGIN
    IF p_media_id IS NULL THEN RETURN; END IF;
    PERFORM 1 FROM public.media_assets m
     WHERE m.id = p_media_id AND m.deleted_at IS NULL
     FOR UPDATE OF m;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Media is unavailable for attachment'
          USING ERRCODE = '23514';
    END IF;
END;
$body$;
REVOKE ALL ON FUNCTION public.basubasa_cleanup_assert_attachable_v1(UUID) FROM PUBLIC;

-- Replace the Stage3A Story attachment trigger function in place.
-- Row-level EXCLUSIVE locks serialize competing Story/Post/Reel/avatar
-- attachment transactions by the same media_assets row.
CREATE OR REPLACE FUNCTION public.basubasa_story_media_ownership_guard_v1()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public AS $body$
DECLARE
    asset_owner uuid;
    asset_deleted timestamptz;
    asset_status varchar;
BEGIN
    SELECT m.owner_account_id, m.deleted_at, m.status
      INTO asset_owner, asset_deleted, asset_status
      FROM public.media_assets m
     WHERE m.id = NEW.media_id
     FOR UPDATE OF m;

    IF NOT FOUND OR asset_owner IS DISTINCT FROM NEW.account_id
       OR asset_deleted IS NOT NULL OR asset_status IS DISTINCT FROM 'ready' THEN
        RAISE EXCEPTION 'Story media unavailable or owned by another account'
          USING ERRCODE = '23514';
    END IF;

    IF EXISTS (SELECT 1 FROM public.posts p WHERE p.media_id = NEW.media_id)
       OR EXISTS (SELECT 1 FROM public.reels r WHERE
            r.video_media_id = NEW.media_id OR r.thumbnail_media_id = NEW.media_id)
       OR EXISTS (SELECT 1 FROM public.normal_profiles np
            WHERE np.avatar_media_id = NEW.media_id)
    THEN
        RAISE EXCEPTION 'Media is already attached elsewhere'
          USING ERRCODE = '23514';
    END IF;

    -- A previously tombstoned or physically completed queue entry must
    -- never be revived merely by creating a Story.
    IF EXISTS (
        SELECT 1 FROM public.basubasa_media_cleanup_queue q
        WHERE q.media_id = NEW.media_id
          AND q.state IN ('tombstoned', 'retry', 'complete')
    ) THEN
        RAISE EXCEPTION 'Story media is already queued for removal'
          USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$body$;
REVOKE ALL ON FUNCTION public.basubasa_story_media_ownership_guard_v1() FROM PUBLIC;

-- Prevent media IDs already associated with a Story (even an expired or
-- soft-deleted Story) from later becoming a normal public Post or avatar.
-- This avoids accidentally reclassifying 24-hour media as permanent content.
CREATE FUNCTION public.basubasa_story_exclusive_other_attach_v1()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public AS $body$
DECLARE
    candidate uuid;
BEGIN
    IF TG_TABLE_NAME = 'posts' THEN
        IF NEW.media_id IS NULL THEN RETURN NEW; END IF;
        PERFORM 1 FROM public.media_assets m
         WHERE m.id = NEW.media_id FOR UPDATE OF m;
        IF EXISTS (SELECT 1 FROM public.stories s WHERE s.media_id = NEW.media_id) THEN
            RAISE EXCEPTION 'Story media cannot be reused by a Post' USING ERRCODE = '23514';
        END IF;
    ELSIF TG_TABLE_NAME = 'normal_profiles' THEN
        IF NEW.avatar_media_id IS NULL THEN RETURN NEW; END IF;
        PERFORM 1 FROM public.media_assets m
         WHERE m.id = NEW.avatar_media_id FOR UPDATE OF m;
        IF EXISTS (SELECT 1 FROM public.stories s WHERE s.media_id = NEW.avatar_media_id) THEN
            RAISE EXCEPTION 'Story media cannot be reused as an avatar' USING ERRCODE = '23514';
        END IF;
    ELSIF TG_TABLE_NAME = 'reels' THEN
        -- A consistent media lock ordering avoids deadlock when two media
        -- objects are simultaneously attached to a Reel.
        FOR candidate IN
            SELECT DISTINCT id FROM unnest(ARRAY[NEW.video_media_id, NEW.thumbnail_media_id]) AS v(id)
             WHERE id IS NOT NULL ORDER BY id
        LOOP
            PERFORM 1 FROM public.media_assets m WHERE m.id = candidate FOR UPDATE OF m;
            IF EXISTS (SELECT 1 FROM public.stories s WHERE s.media_id = candidate) THEN
                RAISE EXCEPTION 'Story media cannot be reused by a Reel' USING ERRCODE = '23514';
            END IF;
        END LOOP;
    ELSE
        RAISE EXCEPTION 'Unexpected attachment table' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$body$;
REVOKE ALL ON FUNCTION public.basubasa_story_exclusive_other_attach_v1() FROM PUBLIC;

CREATE TRIGGER basubasa_story_exclusive_post_v1
BEFORE INSERT OR UPDATE OF media_id ON public.posts
FOR EACH ROW EXECUTE FUNCTION public.basubasa_story_exclusive_other_attach_v1();
CREATE TRIGGER basubasa_story_exclusive_avatar_v1
BEFORE INSERT OR UPDATE OF avatar_media_id ON public.normal_profiles
FOR EACH ROW EXECUTE FUNCTION public.basubasa_story_exclusive_other_attach_v1();
CREATE TRIGGER basubasa_story_exclusive_reel_v1
BEFORE INSERT OR UPDATE OF video_media_id, thumbnail_media_id ON public.reels
FOR EACH ROW EXECUTE FUNCTION public.basubasa_story_exclusive_other_attach_v1();

-- Guard the existing auditable cleanup QUEUE against deletion of actively
-- accessible Stories or Stories retained by a non-deleted Highlight.
-- This guards QUEUE state transitions only: direct storage deletion by
-- other workers MUST be reviewed separately before public release.
CREATE FUNCTION public.basubasa_story_cleanup_queue_guard_v1()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public AS $body$
BEGIN
    IF NEW.state NOT IN ('tombstoned', 'retry', 'complete') THEN
        RETURN NEW;
    END IF;
    PERFORM 1 FROM public.media_assets m WHERE m.id = NEW.media_id FOR UPDATE OF m;
    IF EXISTS (
        SELECT 1 FROM public.stories s WHERE s.media_id = NEW.media_id
          AND s.deleted_at IS NULL
          AND (s.expires_at > now() OR EXISTS (
               SELECT 1 FROM public.story_highlight_items hi
               JOIN public.story_highlights h ON h.id=hi.highlight_id
                WHERE hi.story_id=s.id AND h.deleted_at IS NULL
          ))
    ) THEN
        RAISE EXCEPTION 'Story or Highlight still retains this media'
          USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$body$;
REVOKE ALL ON FUNCTION public.basubasa_story_cleanup_queue_guard_v1() FROM PUBLIC;
CREATE TRIGGER basubasa_story_cleanup_queue_guard_v1
BEFORE INSERT OR UPDATE OF state, media_id
ON public.basubasa_media_cleanup_queue
FOR EACH ROW EXECUTE FUNCTION public.basubasa_story_cleanup_queue_guard_v1();

-- Read-only inspection view; does not itself schedule any destructive job.
CREATE VIEW public.basubasa_story_retention_audit_v1 AS
SELECT s.id AS story_id, s.media_id, s.account_id,
       (s.deleted_at IS NULL AND s.expires_at > now()) AS active_story,
       EXISTS (SELECT 1 FROM public.story_highlight_items hi
                 JOIN public.story_highlights h ON h.id = hi.highlight_id
                WHERE hi.story_id=s.id AND h.deleted_at IS NULL) AS highlighted,
       (s.expires_at <= now()) AS expired,
       (s.deleted_at IS NOT NULL) AS owner_deleted
FROM public.stories s;
DO $grant$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'socialapp') THEN
        GRANT SELECT ON public.basubasa_story_retention_audit_v1 TO socialapp;
    END IF;
END;
$grant$;
