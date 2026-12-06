BEGIN;

SET LOCAL lock_timeout = '5s';

CREATE FUNCTION public.basubasa_cleanup_hold_guard_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
    media_deleted TIMESTAMPTZ;
    cleanup_state TEXT;
BEGIN
    -- Coordinate retention holds with the cleanup worker,
    -- which acquires FOR UPDATE on this same media row.
    SELECT m.deleted_at
    INTO media_deleted
    FROM public.media_assets m
    WHERE m.id = NEW.media_id
    FOR SHARE OF m;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Media does not exist'
            USING ERRCODE = '23514';
    END IF;

    SELECT q.state INTO cleanup_state
    FROM public.basubasa_media_cleanup_queue q
    WHERE q.media_id = NEW.media_id;

    IF cleanup_state = 'complete' THEN
        RAISE EXCEPTION
            'Media storage removal already completed'
            USING ERRCODE = '23514';
    END IF;

    IF media_deleted IS NOT NULL
       AND cleanup_state IS DISTINCT FROM 'tombstoned'
       AND cleanup_state IS DISTINCT FROM 'retry'
    THEN
        RAISE EXCEPTION
            'Media unavailable for retention hold'
            USING ERRCODE = '23514';
    END IF;

    RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION
public.basubasa_cleanup_hold_guard_v1()
FROM PUBLIC;

CREATE TRIGGER basubasa_cleanup_hold_guard_v1
BEFORE INSERT OR UPDATE OF media_id, reason, expires_at
ON public.basubasa_media_cleanup_holds
FOR EACH ROW
EXECUTE FUNCTION
public.basubasa_cleanup_hold_guard_v1();

COMMIT;
