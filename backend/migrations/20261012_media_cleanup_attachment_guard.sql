BEGIN;

-- Lock the media row while an attachment is being created.
-- A future cleanup worker must acquire a conflicting row lock
-- before marking a media asset deleted.
CREATE FUNCTION public.basubasa_cleanup_assert_attachable_v1(
    p_media_id UUID
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
BEGIN
    IF p_media_id IS NULL THEN
        RETURN;
    END IF;

    PERFORM 1
    FROM public.media_assets m
    WHERE m.id = p_media_id
      AND m.deleted_at IS NULL
    FOR SHARE OF m;

    IF NOT FOUND THEN
        RAISE EXCEPTION
            'Media is unavailable for attachment'
            USING ERRCODE = '23514';
    END IF;
END;
$function$;

REVOKE ALL
ON FUNCTION public.basubasa_cleanup_assert_attachable_v1(UUID)
FROM PUBLIC;

-- One trigger function for the three media-reference tables.
CREATE FUNCTION public.basubasa_media_attachment_guard_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
    referenced_id UUID;
BEGIN
    IF TG_TABLE_NAME = 'posts' THEN
        PERFORM public.basubasa_cleanup_assert_attachable_v1(
            NEW.media_id
        );

    ELSIF TG_TABLE_NAME = 'normal_profiles' THEN
        PERFORM public.basubasa_cleanup_assert_attachable_v1(
            NEW.avatar_media_id
        );

    ELSIF TG_TABLE_NAME = 'reels' THEN
        -- Consistent lock ordering reduces deadlock risk.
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
            PERFORM public.basubasa_cleanup_assert_attachable_v1(
                referenced_id
            );
        END LOOP;

    ELSE
        RAISE EXCEPTION
            'Unexpected media attachment table';
    END IF;

    RETURN NEW;
END;
$function$;

REVOKE ALL
ON FUNCTION public.basubasa_media_attachment_guard_v1()
FROM PUBLIC;

CREATE TRIGGER basubasa_posts_media_guard_v1
BEFORE INSERT OR UPDATE OF media_id
ON public.posts
FOR EACH ROW
EXECUTE FUNCTION public.basubasa_media_attachment_guard_v1();

CREATE TRIGGER basubasa_reels_media_guard_v1
BEFORE INSERT OR UPDATE OF video_media_id, thumbnail_media_id
ON public.reels
FOR EACH ROW
EXECUTE FUNCTION public.basubasa_media_attachment_guard_v1();

CREATE TRIGGER basubasa_avatars_media_guard_v1
BEFORE INSERT OR UPDATE OF avatar_media_id
ON public.normal_profiles
FOR EACH ROW
EXECUTE FUNCTION public.basubasa_media_attachment_guard_v1();

-- Validate the helper before committing the migration.
DO $test$
DECLARE
    existing_media UUID;
    missing_media UUID :=
        '00000000-0000-4000-8000-000000000001';
    rejected BOOLEAN := FALSE;
BEGIN
    SELECT id
    INTO existing_media
    FROM public.media_assets
    WHERE deleted_at IS NULL
    ORDER BY created_at
    LIMIT 1;

    IF existing_media IS NULL THEN
        RAISE EXCEPTION
            'No active media available for guard test';
    END IF;

    PERFORM public.basubasa_cleanup_assert_attachable_v1(
        existing_media
    );

    RAISE NOTICE 'Existing media accepted: PASS';

    IF EXISTS (
        SELECT 1
        FROM public.media_assets
        WHERE id = missing_media
    ) THEN
        RAISE EXCEPTION 'Test UUID unexpectedly exists';
    END IF;

    BEGIN
        PERFORM public.basubasa_cleanup_assert_attachable_v1(
            missing_media
        );
    EXCEPTION
        WHEN check_violation THEN
            rejected := TRUE;
    END;

    IF NOT rejected THEN
        RAISE EXCEPTION
            'Nonexistent media was not rejected';
    END IF;

    RAISE NOTICE 'Unavailable media rejected: PASS';
END;
$test$;

COMMIT;
