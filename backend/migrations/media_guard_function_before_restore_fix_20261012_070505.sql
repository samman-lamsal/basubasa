CREATE OR REPLACE FUNCTION public.basubasa_media_attachment_guard_v1()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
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
$function$
