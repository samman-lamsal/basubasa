BEGIN;

ALTER TABLE reel_comments
    ADD COLUMN IF NOT EXISTS gif_provider VARCHAR(20),
    ADD COLUMN IF NOT EXISTS gif_provider_id VARCHAR(255),
    ADD COLUMN IF NOT EXISTS gif_url TEXT,
    ADD COLUMN IF NOT EXISTS gif_preview_url TEXT;

ALTER TABLE reel_comments
    ALTER COLUMN content DROP NOT NULL;

ALTER TABLE reel_comments
    DROP CONSTRAINT IF EXISTS reel_comments_content_check;

ALTER TABLE reel_comments
    DROP CONSTRAINT IF EXISTS reel_comments_body_check;

ALTER TABLE reel_comments
    ADD CONSTRAINT reel_comments_body_check
    CHECK (
        (
            content IS NOT NULL

            AND char_length(
                btrim(content)
            ) BETWEEN 1 AND 3000

            AND gif_provider IS NULL
            AND gif_provider_id IS NULL
            AND gif_url IS NULL
            AND gif_preview_url IS NULL
        )

        OR

        (
            content IS NULL

            AND gif_provider = 'klipy'

            AND gif_provider_id IS NOT NULL
            AND char_length(
                btrim(gif_provider_id)
            ) BETWEEN 1 AND 255

            AND gif_url IS NOT NULL
            AND char_length(
                btrim(gif_url)
            ) BETWEEN 1 AND 2048

            AND (
                gif_preview_url IS NULL

                OR char_length(
                    btrim(gif_preview_url)
                ) BETWEEN 1 AND 2048
            )
        )
    );

COMMIT;
