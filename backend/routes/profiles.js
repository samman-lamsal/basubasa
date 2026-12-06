
const {logError:logFailureSafely}=require('../services/safeErrorLog');
const postIdentity = require("../services/postIdentity");
const { approvedAvatarSQL } = require("../services/approvedAvatar");
const express = require("express");
const pool = require("../db");
const accountWriterTransaction = require("../services/accountWriterTransaction");

const mediaPublicUrl = require("../services/mediaPublicUrl");
const { postMediaFields } = require("../services/mediaPlaybackReference");
const requireAuth = require("../middleware/auth");
const optionalAuth = require("../middleware/optionalAuth");
const router = express.Router();
router.use(require("../services/postIdentity").identityResponseHeaders);

const PUBLIC_BASE_URL =
    process.env.PUBLIC_BASE_URL || "https://basubasa.com";

function isUuid(value) {
    return (
        typeof value === "string" &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
    );
}

// Public profile by username
// Example: GET /api/profiles/user2
router.get("/:username", optionalAuth, async (req, res) => {
    const username = req.params.username.trim().toLowerCase();

    try {
        const profileResult = await pool.query(
            `SELECT
                a.id AS account_id,
                np.username,
                np.display_name,
                np.bio,
                np.avatar_media_id,
                CASE
    WHEN am.id IS NOT NULL
     AND am.owner_account_id = np.account_id
     AND am.media_type = 'image'
     AND am.purpose = 'avatar'
     AND am.status = 'ready'
     AND am.deleted_at IS NULL
     AND (am.storage_provider IN ('local', 'r2') AND am.public_delivery_status = 'approved' AND am.public_delivery_approved_at IS NOT NULL)
    THEN np.avatar_url
    ELSE NULL
END AS avatar_url,
                np.created_at,
                np.is_private
             FROM normal_profiles np
             JOIN accounts a
                ON a.id = np.account_id
             LEFT JOIN media_assets am
                ON am.id = np.avatar_media_id
             WHERE np.username = $1
               AND a.account_type = 'normal'
               AND a.status = 'active'
               AND (a.suspended_until IS NULL
                    OR a.suspended_until <= NOW())
               AND ($2::uuid IS NULL OR NOT EXISTS (
                   SELECT 1 FROM blocks b
                   WHERE (
                       b.blocker_account_id = a.id
                       AND b.blocked_account_id = $2::uuid
                   ) OR (
                       b.blocker_account_id = $2::uuid
                       AND b.blocked_account_id = a.id
                   )
               ))`,
            [username, req.user?.id || null]
        );

        if (profileResult.rowCount === 0) {
            return res.status(404).json({
                success: false,
                error: "Profile not found"
            });
        }

        const profile = profileResult.rows[0];

        const countsResult = await pool.query(
            `SELECT
                (SELECT COUNT(*)::int
                 FROM follows
                 WHERE followed_account_id = $1) AS followers,

                (SELECT COUNT(*)::int
                 FROM follows
                 WHERE follower_account_id = $1) AS following,

                (SELECT COUNT(*)::int
                 FROM posts p
                 WHERE account_id = $1
                   AND anonymous_alias_id IS NULL
                   AND ${postIdentity.policy.normalPost}
                   AND ${postIdentity.IDENTITY_SCHEMA_READY ? "TRUE" : `NOT EXISTS (SELECT 1 FROM anonymous_aliases history_alias
                       WHERE history_alias.account_id = p.account_id AND history_alias.context_id = p.id)`}
                   AND deleted_at IS NULL
                   AND (expires_at IS NULL OR expires_at > NOW())) AS posts`,
            [profile.account_id]
        );

        const counts = countsResult.rows[0];

        return res.json({
            success: true,
            profile: {
                accountId: profile.account_id,
                username: profile.username,
                displayName: profile.display_name,
                bio: profile.bio,
                isPrivate: profile.is_private,
                avatarMediaId: profile.avatar_media_id,
                avatarUrl: profile.avatar_url,
                joinedAt: profile.created_at,
                counts: {
                    posts: counts.posts,
                    followers: counts.followers,
                    following: counts.following
                }
            }
        });

    } catch (error) {
        logFailureSafely('api.route',"Load profile error:", error);

        return res.status(500).json({
            success: false,
            error: "Could not load profile"
        });
    }
});
// Edit the logged-in normal user's public profile
router.patch("/me", requireAuth, async (req, res) => {
    if (req.user.accountType !== "normal") {
        return res.status(403).json({
            success: false,
            error: "Anonymous accounts do not have public profiles"
        });
    }

    const {
        displayName,
        bio,
        avatarMediaId,
        avatarUrl
    } = req.body || {};

    // Arbitrary external avatar URLs are no longer accepted.
    if (avatarUrl !== undefined) {
        return res.status(400).json({
            success: false,
            error: "Use avatarMediaId instead of avatarUrl"
        });
    }

    if (
        avatarMediaId !== undefined &&
        avatarMediaId !== null &&
        !isUuid(avatarMediaId)
    ) {
        return res.status(400).json({
            success: false,
            error: "Invalid avatarMediaId"
        });
    }

    const updates = [];
    const values = [];

    if (displayName !== undefined) {
        if (
            typeof displayName !== "string" ||
            !displayName.trim() ||
            displayName.trim().length > 80
        ) {
            return res.status(400).json({
                success: false,
                error: "Display name must be between 1 and 80 characters"
            });
        }

        values.push(displayName.trim());
        updates.push(`display_name = $${values.length}`);
    }

    if (bio !== undefined) {
        if (
            bio !== null &&
            (typeof bio !== "string" || bio.length > 300)
        ) {
            return res.status(400).json({
                success: false,
                error: "Bio cannot exceed 300 characters"
            });
        }

        values.push(bio === null ? null : bio.trim());
        updates.push(`bio = $${values.length}`);
    }

    if (updates.length === 0 && avatarMediaId === undefined) {
        return res.status(400).json({
            success: false,
            error: "No profile changes provided"
        });
    }

    let rejection;
    try {
        const result = await accountWriterTransaction(pool, [req.user.id], async client => {
    if (avatarMediaId !== undefined) {
        if (avatarMediaId === null) {
            updates.push("avatar_media_id = NULL");
            updates.push("avatar_url = NULL");
        } else {
                const mediaResult = await client.query(
                    `SELECT id, object_key, storage_provider
                     FROM media_assets
                     WHERE id = $1
                       AND owner_account_id = $2
                       AND media_type = 'image'
                       AND purpose = 'avatar'
                       AND status = 'ready'
                       AND deleted_at IS NULL
                       AND storage_provider IN ('local', 'r2')
                       -- Moderator-rejected/revoked media is never attachable.
                       AND public_delivery_status IN ('pending', 'approved')
                     LIMIT 1 FOR SHARE`,
                    [avatarMediaId, req.user.id]
                );

                if (mediaResult.rowCount === 0) {
                    rejection = Object.assign(new Error("Avatar does not exist or cannot be used"), {status:400});
                    throw rejection;
                }

                const resolvedAvatarUrl =
                    mediaPublicUrl(mediaResult.rows[0]);

                values.push(avatarMediaId);
                updates.push(`avatar_media_id = $${values.length}`);

                values.push(resolvedAvatarUrl);
                updates.push(`avatar_url = $${values.length}`);

        }
    }

        values.push(req.user.id);
        return client.query(
            `UPDATE normal_profiles
             SET ${updates.join(", ")}
             WHERE account_id = $${values.length}
             RETURNING
                account_id,
                username,
                display_name,
                bio,
                avatar_media_id,
                avatar_url`,
            values
        );
        }, { user: req.user, accountType: "normal", allowRestricted: true });

        if (result.rowCount === 0) {
            return res.status(404).json({
                success: false,
                error: "Profile not found"
            });
        }

        const profile = result.rows[0];

        return res.json({
            success: true,
            profile: {
                accountId: profile.account_id,
                username: profile.username,
                displayName: profile.display_name,
                bio: profile.bio,
                avatarUrl: profile.avatar_url
            }
        });

    } catch (error) {
        if (error === rejection) return res.status(400).json({success:false,error:rejection.message});
        if (error.code === 'SOCIAL_AUTHORIZATION_DENIED') return res.status(401).json({success:false,error:'Mutation authorization is no longer valid'});
        logFailureSafely('api.route',"Update profile error:", error);

        return res.status(500).json({
            success: false,
            error: "Could not update profile"
        });
    }
});
// Get posts from a normal user's public profile
// GET /api/profiles/:username/posts
router.get("/:username/posts", optionalAuth, async (req, res) => {
    const username = req.params.username.trim().toLowerCase();
    const viewerId = req.user ? req.user.id : null;

    const requestedLimit = Number(req.query.limit || 20);

    const limit =
        Number.isInteger(requestedLimit) &&
        requestedLimit >= 1 &&
        requestedLimit <= 50
            ? requestedLimit
            : 20;

    const cursor = typeof req.query.cursor === "string"
        ? req.query.cursor
        : null;

    let cursorTime = null;
    let cursorId = null;

    if (cursor) {
        try {
            const decoded = JSON.parse(
                Buffer.from(cursor, "base64url").toString("utf8")
            );

            if (
                !decoded ||
                typeof decoded.t !== "string" ||
                typeof decoded.id !== "string" ||
                Number.isNaN(Date.parse(decoded.t))
            ) {
                throw new Error("Invalid cursor");
            }

            cursorTime = decoded.t;
            cursorId = decoded.id;
        } catch {
            return res.status(400).json({
                success: false,
                error: "Invalid pagination cursor"
            });
        }
    }

    try {
        const profileResult = await pool.query(
            `SELECT np.account_id, np.username, np.display_name, np.is_private, ${approvedAvatarSQL('np')} AS avatar_url
             FROM normal_profiles np
             JOIN accounts a ON a.id = np.account_id
             WHERE np.username = $1
               AND a.status = 'active'
               AND (a.suspended_until IS NULL
                    OR a.suspended_until <= NOW())
               AND ($2::uuid IS NULL OR NOT EXISTS (
                   SELECT 1 FROM blocks b
                   WHERE (
                       b.blocker_account_id = a.id
                       AND b.blocked_account_id = $2::uuid
                   ) OR (
                       b.blocker_account_id = $2::uuid
                       AND b.blocked_account_id = a.id
                   )
               ))`,
            [username, viewerId]
        );

        if (profileResult.rowCount === 0) {
            return res.status(404).json({
                success: false,
                error: "Profile not found"
            });
        }

        const profile = profileResult.rows[0];

        const postsResult = await pool.query(
            `SELECT
                p.id,
                ${postIdentity.policy.postMode} AS identity_mode,
                p.content,
                CASE
    WHEN m.id IS NOT NULL
     AND m.owner_account_id = p.account_id
     AND m.status = 'ready'
     AND m.deleted_at IS NULL
     AND (m.storage_provider IN ('local', 'r2') AND m.public_delivery_status = 'approved' AND m.public_delivery_approved_at IS NOT NULL)
    THEN p.media_url
    ELSE NULL
END AS media_url,
                p.media_id,
                p.anonymous_alias_id,
                p.created_at,
                to_char(
                    p.created_at AT TIME ZONE 'UTC',
                    'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
                ) AS cursor_created_at,
                p.expires_at,

                (SELECT COUNT(*)::int
                 FROM reactions r
                 WHERE r.post_id = p.id
                   AND r.reaction = 'like') AS likes,

                (SELECT COUNT(*)::int
                 FROM reactions r
                 WHERE r.post_id = p.id
                   AND r.reaction = 'dislike') AS dislikes,

                (SELECT COUNT(*)::int
                 FROM comments c
                 WHERE c.post_id = p.id
                   AND c.deleted_at IS NULL
                   AND ${postIdentity.readableCommentIdentitySQL}) AS comment_count,

                (SELECT r.reaction
                 FROM reactions r
                 WHERE r.post_id = p.id
                   AND r.account_id = $2
                 LIMIT 1) AS my_reaction,

                EXISTS (
                    SELECT 1
                    FROM saved_posts sp
                    WHERE sp.post_id = p.id
                      AND sp.account_id = $2
                ) AS is_saved

             FROM posts p
             LEFT JOIN media_assets m ON m.id = p.media_id

             WHERE p.account_id = $1
               AND p.anonymous_alias_id IS NULL
               AND ${postIdentity.policy.normalPost}
               AND ${postIdentity.IDENTITY_SCHEMA_READY ? "TRUE" : `NOT EXISTS (SELECT 1 FROM anonymous_aliases history_alias
                   WHERE history_alias.account_id = p.account_id AND history_alias.context_id = p.id)`}
               AND p.deleted_at IS NULL
               AND ${postIdentity.readablePostIdentitySQL}
               AND (p.expires_at IS NULL OR p.expires_at > NOW())

               AND (
                   $2::uuid IS NULL
                   OR NOT EXISTS (
                       SELECT 1
                       FROM blocks b
                       WHERE
                           (
                               b.blocker_account_id = $2
                               AND b.blocked_account_id = p.account_id
                           )
                           OR
                           (
                               b.blocker_account_id = p.account_id
                               AND b.blocked_account_id = $2
                           )
                   )
               )

               AND (
                   NOT EXISTS (
                       SELECT 1 FROM normal_profiles privacy_np
                       WHERE privacy_np.account_id = p.account_id
                         AND privacy_np.is_private = TRUE
                   )
                   OR p.account_id = $2::uuid
                   OR EXISTS (
                       SELECT 1 FROM follows privacy_follow
                       WHERE privacy_follow.follower_account_id = $2::uuid
                         AND privacy_follow.followed_account_id = p.account_id
                   )
               )
               AND (
                   $3::timestamptz IS NULL
                   OR (p.created_at, p.id) < ($3::timestamptz, $4::uuid)
               )

             ORDER BY p.created_at DESC, p.id DESC
             LIMIT $5`,
            [
                profile.account_id,
                viewerId,
                cursorTime,
                cursorId,
                limit + 1
            ]
        );

        const hasMore = postsResult.rows.length > limit;

        const pageRows = hasMore
            ? postsResult.rows.slice(0, limit)
            : postsResult.rows;

        const posts = pageRows.map(post => ({
            id: post.id,
            content: post.content,
            // The query returns only this normal account's own named posts (alias-free, normal-mode); give the media
            // policy the author identity it checks, so approved photos are shown on the profile like in the feed.
            ...postMediaFields({ ...post, account_type: "normal", username: profile.username }, profile.is_private === true),
            createdAt: post.created_at,
            expiresAt: post.expires_at,
            likes: post.likes,
            dislikes: post.dislikes,
            commentCount: post.comment_count,
            myReaction: post.my_reaction,
            isSaved: post.is_saved
        }));

        const lastRow =
            pageRows.length > 0
                ? pageRows[pageRows.length - 1]
                : null;

        const nextCursor =
            hasMore && lastRow
                ? Buffer.from(
                    JSON.stringify({
                        t: lastRow.cursor_created_at,
                        id: lastRow.id
                    })
                ).toString("base64url")
                : null;

        return res.json({
            success: true,
            profile: {
                username: profile.username,
                displayName: profile.display_name,
                avatarUrl: profile.avatar_url
            },
            posts,
            pagination: {
                hasMore,
                nextCursor
            }
        });

    } catch (error) {
        logFailureSafely('api.route',"Profile posts error:", error);

        return res.status(500).json({
            success: false,
            error: "Could not load profile posts"
        });
    }
});
module.exports = router;
