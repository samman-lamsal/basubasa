BEGIN;

ALTER TABLE media_assets
    DROP CONSTRAINT media_assets_purpose_check;

ALTER TABLE media_assets
    ADD CONSTRAINT media_assets_purpose_check
    CHECK (
        purpose IN ('post', 'avatar', 'reel')
    );

CREATE TABLE reels (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    account_id UUID NOT NULL
        REFERENCES accounts(id)
        ON DELETE CASCADE,

    anonymous_alias_id UUID
        REFERENCES anonymous_aliases(id),

    video_media_id UUID NOT NULL UNIQUE
        REFERENCES media_assets(id),

    thumbnail_media_id UUID NOT NULL UNIQUE
        REFERENCES media_assets(id),

    caption TEXT,

    duration_ms INTEGER NOT NULL
        CHECK (
            duration_ms > 0
            AND duration_ms <= 60000
        ),

    width INTEGER NOT NULL
        CHECK (width > 0),

    height INTEGER NOT NULL
        CHECK (height > 0),

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    deleted_at TIMESTAMPTZ,

    CHECK (
        caption IS NULL
        OR char_length(caption) <= 2200
    )
);

CREATE INDEX idx_reels_feed
    ON reels (created_at DESC, id DESC)
    WHERE deleted_at IS NULL;

CREATE INDEX idx_reels_account
    ON reels (account_id, created_at DESC)
    WHERE deleted_at IS NULL;

CREATE INDEX idx_reels_alias
    ON reels (anonymous_alias_id)
    WHERE anonymous_alias_id IS NOT NULL
      AND deleted_at IS NULL;

COMMIT;
