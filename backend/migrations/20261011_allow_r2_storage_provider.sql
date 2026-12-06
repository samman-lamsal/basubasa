BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE public.media_assets
    DROP CONSTRAINT media_assets_storage_provider_check,
    ADD CONSTRAINT media_assets_storage_provider_check
    CHECK (
        storage_provider IN (
            'local',
            'object_storage',
            'r2'
        )
    );

COMMIT;
