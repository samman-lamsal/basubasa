BEGIN;

CREATE OR REPLACE FUNCTION
public.basubasa_media_attachment_guard_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
    referenced_id UUID;
BEGIN
    IF TG_TABLE_NAME = 'posts' THEN

        -- Deleting or expiring a post must always remain possible.
        -- Only active posts need attachable media.
        IF NEW.deleted_at IS NULL
           AND (
               NEW.expires_at IS NULL
               OR NEW.expires_at > NOW()
           )
        THEN
            PERFORM
                public.basubasa_cleanup_assert_attachable_v1(
                    NEW.media_id
                );
        END IF;

    ELSIF TG_TABLE_NAME = 'reels' THEN

        -- Check media when a Reel is created or restored.
        IF NEW.deleted_at IS NULL THEN

            -- Consistent ordering reduces deadlock risk.
            FOR referenced_id IN
                SELECT DISTINCT x.media_id
                FROM unnest(
                    ARRAY[
                        NEW.video_media_id,
                        NEW.thumbnail_media_id
                    ]
                ) AS x(media_id)
                WHERE x.media_id IS NOT NULL
                ORDER BY x.media_id
            LOOP
                PERFORM
                    public.basubasa_cleanup_assert_attachable_v1(
                        referenced_id
                    );
            END LOOP;

        END IF;

    ELSIF TG_TABLE_NAME = 'normal_profiles' THEN

        PERFORM
            public.basubasa_cleanup_assert_attachable_v1(
                NEW.avatar_media_id
            );

    ELSE
        RAISE EXCEPTION 'Unexpected attachment table';
    END IF;

    RETURN NEW;
END;
$function$;

DROP TRIGGER basubasa_posts_media_guard_v1
ON public.posts;

CREATE TRIGGER basubasa_posts_media_guard_v1
BEFORE INSERT OR UPDATE OF
    media_id, deleted_at, expires_at
ON public.posts
FOR EACH ROW
EXECUTE FUNCTION
    public.basubasa_media_attachment_guard_v1();

DROP TRIGGER basubasa_reels_media_guard_v1
ON public.reels;

CREATE TRIGGER basubasa_reels_media_guard_v1
BEFORE INSERT OR UPDATE OF
    video_media_id, thumbnail_media_id, deleted_at
ON public.reels
FOR EACH ROW
EXECUTE FUNCTION
    public.basubasa_media_attachment_guard_v1();

-- Existing avatar trigger remains unchanged.

COMMIT;
