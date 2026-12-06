BEGIN;

CREATE TABLE public.media_safety_legacy_local_allowlist (
    media_id UUID PRIMARY KEY
        REFERENCES public.media_assets(id),
    preserved_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO public.media_safety_legacy_local_allowlist (
    media_id
)
SELECT id
FROM public.media_assets
WHERE storage_provider = 'local'
  AND status = 'ready'
  AND deleted_at IS NULL;

DO $$
DECLARE
    total INTEGER;
BEGIN
    SELECT COUNT(*)
    INTO total
    FROM public.media_safety_legacy_local_allowlist;

    IF total <> 5 THEN
        RAISE EXCEPTION
            'Expected 5 legacy local files, found %',
            total;
    END IF;
END;
$$;

GRANT SELECT
ON public.media_safety_legacy_local_allowlist
TO socialapp;

COMMIT;
