BEGIN;

ALTER TABLE moderation_actions
    ADD COLUMN IF NOT EXISTS reel_id UUID,
    ADD COLUMN IF NOT EXISTS reel_comment_id UUID;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname =
            'moderation_actions_reel_id_fkey'
    ) THEN
        ALTER TABLE moderation_actions
            ADD CONSTRAINT
                moderation_actions_reel_id_fkey
            FOREIGN KEY (reel_id)
            REFERENCES reels(id)
            ON DELETE SET NULL;
    END IF;

    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname =
            'moderation_actions_reel_comment_id_fkey'
    ) THEN
        ALTER TABLE moderation_actions
            ADD CONSTRAINT
                moderation_actions_reel_comment_id_fkey
            FOREIGN KEY (reel_comment_id)
            REFERENCES reel_comments(id)
            ON DELETE SET NULL;
    END IF;
END
$$;

CREATE INDEX IF NOT EXISTS
    moderation_actions_reel_id_idx
ON moderation_actions(reel_id)
WHERE reel_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS
    moderation_actions_reel_comment_id_idx
ON moderation_actions(reel_comment_id)
WHERE reel_comment_id IS NOT NULL;

COMMIT;
