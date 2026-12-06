BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE public.basubasa_media_cleanup_queue
    ADD COLUMN IF NOT EXISTS attempt_count
        INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS last_attempt_at
        TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS next_retry_at
        TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS completed_at
        TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS last_error
        TEXT;

ALTER TABLE public.basubasa_media_cleanup_queue
    DROP CONSTRAINT IF EXISTS
        basubasa_media_cleanup_queue_state_check;

ALTER TABLE public.basubasa_media_cleanup_queue
    ADD CONSTRAINT
        basubasa_media_cleanup_queue_state_check
    CHECK (
        state IN (
            'candidate',
            'held',
            'tombstoned',
            'retry',
            'complete'
        )
    );

ALTER TABLE public.basubasa_media_cleanup_queue
    ADD CONSTRAINT
        basubasa_cleanup_attempt_count_nonnegative
    CHECK (attempt_count >= 0);

CREATE TABLE public.basubasa_media_cleanup_audit (
    id BIGINT GENERATED ALWAYS AS IDENTITY
        PRIMARY KEY,

    media_id UUID NOT NULL
        REFERENCES public.media_assets(id)
        ON DELETE RESTRICT,

    previous_state TEXT,
    new_state TEXT NOT NULL,
    attempt_count INTEGER NOT NULL,
    event_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    database_actor TEXT NOT NULL
        DEFAULT SESSION_USER
);

CREATE INDEX basubasa_media_cleanup_audit_media_idx
ON public.basubasa_media_cleanup_audit
(media_id, event_at DESC);

CREATE OR REPLACE FUNCTION
public.basubasa_cleanup_audit_trigger_v1()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
BEGIN
    IF TG_OP = 'INSERT' THEN

        INSERT INTO public.basubasa_media_cleanup_audit (
            media_id,
            previous_state,
            new_state,
            attempt_count
        )
        VALUES (
            NEW.media_id,
            NULL,
            NEW.state,
            NEW.attempt_count
        );

    ELSIF TG_OP = 'UPDATE' THEN

        IF OLD.state IS DISTINCT FROM NEW.state
           OR OLD.attempt_count IS DISTINCT FROM
              NEW.attempt_count
        THEN

            INSERT INTO
                public.basubasa_media_cleanup_audit (
                    media_id,
                    previous_state,
                    new_state,
                    attempt_count
                )
            VALUES (
                NEW.media_id,
                OLD.state,
                NEW.state,
                NEW.attempt_count
            );

        END IF;
    END IF;

    RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION
public.basubasa_cleanup_audit_trigger_v1()
FROM PUBLIC;

CREATE TRIGGER basubasa_cleanup_audit_v1
AFTER INSERT OR UPDATE OF state, attempt_count
ON public.basubasa_media_cleanup_queue
FOR EACH ROW
EXECUTE FUNCTION
public.basubasa_cleanup_audit_trigger_v1();

GRANT SELECT
ON public.basubasa_media_cleanup_audit
TO socialapp;

COMMIT;
