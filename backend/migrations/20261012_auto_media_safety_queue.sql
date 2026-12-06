BEGIN;

CREATE OR REPLACE FUNCTION
public.basubasa_enqueue_media_safety_job()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog, public
AS $$
BEGIN
    -- Only scan supported new, ready media.
    IF NEW.status <> 'ready'
       OR NEW.deleted_at IS NOT NULL
       OR NEW.media_type NOT IN ('image', 'video')
       OR NEW.storage_provider NOT IN ('local', 'r2')
    THEN
        RETURN NEW;
    END IF;

    -- Do not requeue already-ready media on updates.
    IF TG_OP = 'UPDATE' THEN
        IF OLD.status = 'ready' THEN
            RETURN NEW;
        END IF;
    END IF;

    INSERT INTO public.media_safety_jobs (
        media_id,
        status
    )
    VALUES (
        NEW.id,
        'queued'
    )
    ON CONFLICT (media_id) DO NOTHING;

    RETURN NEW;
END;
$$;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_trigger
        WHERE tgrelid = 'public.media_assets'::regclass
          AND tgname = 'basubasa_media_safety_enqueue'
          AND NOT tgisinternal
    ) THEN
        CREATE TRIGGER basubasa_media_safety_enqueue
        AFTER INSERT OR UPDATE OF status
        ON public.media_assets
        FOR EACH ROW
        EXECUTE FUNCTION
            public.basubasa_enqueue_media_safety_job();
    END IF;
END;
$$;

COMMIT;
