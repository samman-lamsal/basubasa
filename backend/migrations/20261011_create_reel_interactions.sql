BEGIN;

-- =========================================================
-- REEL REACTIONS
-- =========================================================

CREATE TABLE reel_reactions (
    account_id UUID NOT NULL
        REFERENCES accounts(id)
        ON DELETE CASCADE,

    reel_id UUID NOT NULL
        REFERENCES reels(id)
        ON DELETE CASCADE,

    reaction VARCHAR NOT NULL
        CHECK (reaction IN ('like', 'dislike')),

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    PRIMARY KEY (account_id, reel_id)
);

CREATE INDEX idx_reel_reactions_reel
    ON reel_reactions (reel_id, reaction);


-- =========================================================
-- REEL COMMENTS / REPLIES
-- =========================================================

CREATE TABLE reel_comments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    reel_id UUID NOT NULL
        REFERENCES reels(id)
        ON DELETE CASCADE,

    account_id UUID NOT NULL
        REFERENCES accounts(id)
        ON DELETE CASCADE,

    anonymous_alias_id UUID
        REFERENCES anonymous_aliases(id)
        ON DELETE SET NULL,

    parent_comment_id UUID
        REFERENCES reel_comments(id)
        ON DELETE CASCADE,

    content TEXT NOT NULL
        CHECK (
            char_length(content) >= 1
            AND char_length(content) <= 3000
        ),

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    deleted_at TIMESTAMPTZ
);

CREATE INDEX idx_reel_comments_reel
    ON reel_comments (
        reel_id,
        created_at ASC,
        id ASC
    )
    WHERE deleted_at IS NULL;

CREATE INDEX idx_reel_comments_parent
    ON reel_comments (
        parent_comment_id,
        created_at ASC,
        id ASC
    )
    WHERE parent_comment_id IS NOT NULL
      AND deleted_at IS NULL;


-- =========================================================
-- SAVED REELS
-- =========================================================

CREATE TABLE saved_reels (
    account_id UUID NOT NULL
        REFERENCES accounts(id)
        ON DELETE CASCADE,

    reel_id UUID NOT NULL
        REFERENCES reels(id)
        ON DELETE CASCADE,

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    PRIMARY KEY (account_id, reel_id)
);

CREATE INDEX idx_saved_reels_account_created
    ON saved_reels (
        account_id,
        created_at DESC
    );


-- =========================================================
-- REPORTS
-- Keep one unified moderation queue.
-- Exactly one target must be supplied.
-- =========================================================

ALTER TABLE reports
    ADD COLUMN reel_id UUID
        REFERENCES reels(id)
        ON DELETE CASCADE;

ALTER TABLE reports
    ADD COLUMN reel_comment_id UUID
        REFERENCES reel_comments(id)
        ON DELETE CASCADE;

ALTER TABLE reports
    DROP CONSTRAINT reports_check;

ALTER TABLE reports
    ADD CONSTRAINT reports_check
    CHECK (
        num_nonnulls(
            post_id,
            comment_id,
            reel_id,
            reel_comment_id
        ) = 1
    );

CREATE INDEX idx_reports_reel
    ON reports (reel_id)
    WHERE reel_id IS NOT NULL;

CREATE INDEX idx_reports_reel_comment
    ON reports (reel_comment_id)
    WHERE reel_comment_id IS NOT NULL;


-- =========================================================
-- NOTIFICATIONS
-- Existing actor privacy columns are reused.
-- Existing types comment/reply/like/dislike are reused.
-- =========================================================

ALTER TABLE notifications
    ADD COLUMN reel_id UUID
        REFERENCES reels(id)
        ON DELETE CASCADE;

ALTER TABLE notifications
    ADD COLUMN reel_comment_id UUID
        REFERENCES reel_comments(id)
        ON DELETE CASCADE;

CREATE INDEX idx_notifications_reel
    ON notifications (reel_id)
    WHERE reel_id IS NOT NULL;

CREATE INDEX idx_notifications_reel_comment
    ON notifications (reel_comment_id)
    WHERE reel_comment_id IS NOT NULL;


COMMIT;
