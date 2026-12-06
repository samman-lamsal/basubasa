'use strict';

// Fixed route aliases only (r/a/video/thumb). Never interpolate request data.
// This guards metadata and interactions; byte delivery still independently
// verifies scan evidence, moderation, ownership, session and object integrity.
const eligibleReelSQL = `(
    a.deletion_requested_at IS NULL AND a.deactivated_at IS NULL
    AND video.owner_account_id = r.account_id
    AND thumb.owner_account_id = r.account_id
    AND video.purpose = 'reel' AND thumb.purpose = 'reel'
    AND video.media_type = 'video' AND video.mime_type = 'video/mp4'
    AND thumb.media_type = 'image' AND thumb.mime_type = 'image/webp'
    AND video.size_bytes > 0 AND video.size_bytes < 50000000
    AND video.storage_provider IN ('local', 'r2')
    AND thumb.storage_provider IN ('local', 'r2')
    AND (
        (r.anonymous_alias_id IS NULL AND a.account_type = 'normal')
        OR EXISTS (
            SELECT 1 FROM anonymous_aliases reel_identity
            WHERE reel_identity.id = r.anonymous_alias_id
              AND reel_identity.account_id = r.account_id
              AND reel_identity.context_id = r.id
              AND length(reel_identity.public_alias) = 13
              AND reel_identity.public_alias ~ '^anon_[0-9a-f]{8}$'
        )
    )
)`;

function publicReelAuthor(row) {
    if (!row) return null;
    // A persisted alias remains anonymous even if the account later changes.
    if (row.anonymous_alias_id != null) {
        if (row.alias_account_id !== row.account_id || row.alias_context_id !== row.id ||
            typeof row.public_alias !== 'string' || row.public_alias.length !== 13 ||
            !/^anon_[0-9a-f]{8}$/.test(row.public_alias)) return null;
        return { type: 'anonymous', alias: row.public_alias };
    }
    // Undefined projection is not evidence of a normal legacy Reel.
    if (row.anonymous_alias_id !== null || row.account_type !== 'normal') return null;
    return { type: 'normal', username: row.username, displayName: row.display_name, avatarUrl: row.avatar_url };
}

// notifications alias n, recipient parameter $1. Security/moderation notices
// survive takedown; social notifications require the same current Reel access.
const visibleReelNotificationSQL = `(n.reel_id IS NULL
    OR n.type NOT IN ('like', 'dislike', 'comment', 'reply')
    OR EXISTS (
        SELECT 1 FROM reels r
        JOIN accounts a ON a.id = r.account_id
        LEFT JOIN normal_profiles np ON np.account_id = r.account_id
        JOIN media_assets video ON video.id = r.video_media_id
        JOIN media_assets thumb ON thumb.id = r.thumbnail_media_id
        WHERE r.id = n.reel_id AND r.deleted_at IS NULL
          AND a.status = 'active'
          AND (a.suspended_until IS NULL OR a.suspended_until <= NOW())
          AND ${eligibleReelSQL}
          AND video.status = 'ready' AND thumb.status = 'ready'
          AND video.deleted_at IS NULL AND thumb.deleted_at IS NULL
          AND video.public_delivery_status = 'approved' AND thumb.public_delivery_status = 'approved'
          AND video.public_delivery_approved_at IS NOT NULL AND thumb.public_delivery_approved_at IS NOT NULL
          AND (COALESCE(np.is_private, FALSE) = FALSE OR r.account_id = $1::uuid
               OR EXISTS (SELECT 1 FROM follows f WHERE f.follower_account_id = $1::uuid AND f.followed_account_id = r.account_id))
          AND NOT EXISTS (SELECT 1 FROM blocks b
              WHERE (b.blocker_account_id = $1::uuid AND b.blocked_account_id = r.account_id)
                 OR (b.blocked_account_id = $1::uuid AND b.blocker_account_id = r.account_id))
    ))`;

// Fixed parameters: $1 Reel UUID, $2 viewer UUID (nullable). Reuse in the
// data query as well as admission middleware, so an earlier read cannot grant
// access to comments after a committed visibility change.
const authorizedReelReadSQL = `SELECT r.account_id
             FROM reels r
             JOIN accounts a ON a.id = r.account_id
             LEFT JOIN normal_profiles np ON np.account_id = r.account_id
             JOIN media_assets video ON video.id = r.video_media_id
             JOIN media_assets thumb ON thumb.id = r.thumbnail_media_id
             WHERE r.id = $1
               AND r.deleted_at IS NULL
               AND a.status = 'active'
               AND ${eligibleReelSQL}
               AND (a.suspended_until IS NULL OR a.suspended_until <= NOW())
               AND video.status = 'ready' AND thumb.status = 'ready'
               AND video.deleted_at IS NULL AND thumb.deleted_at IS NULL
               AND video.public_delivery_status = 'approved'
               AND thumb.public_delivery_status = 'approved'
               AND video.public_delivery_approved_at IS NOT NULL
               AND thumb.public_delivery_approved_at IS NOT NULL
               AND (
                   COALESCE(np.is_private, FALSE) = FALSE
                   OR r.account_id = $2::uuid
                   OR EXISTS (
                       SELECT 1 FROM follows f
                       WHERE f.follower_account_id = $2::uuid
                         AND f.followed_account_id = r.account_id
                   )
               )
               AND (
                   $2::uuid IS NULL OR NOT EXISTS (
                       SELECT 1 FROM blocks b
                       WHERE (b.blocker_account_id = $2::uuid AND b.blocked_account_id = r.account_id)
                          OR (b.blocker_account_id = r.account_id AND b.blocked_account_id = $2::uuid)
                   )
               )
             LIMIT 1`;

module.exports = { eligibleReelSQL, publicReelAuthor, visibleReelNotificationSQL, authorizedReelReadSQL };
