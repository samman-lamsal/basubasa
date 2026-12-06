const {logError}=require('../services/safeErrorLog');
const postIdentity = require("../services/postIdentity");
const express = require("express");
const pool = require("../db");
const optionalAuth = require("../middleware/optionalAuth");
const { postMediaFields } = require("../services/mediaPlaybackReference");
const {isUuid}=require('../services/accessTokenPolicy');

const router = express.Router();
router.use(require("../services/postIdentity").identityResponseHeaders);


// Search normal users and public posts
// GET /api/search?q=hello
router.get("/", optionalAuth, async (req, res) => {
    // Bound work before trimming or decoding user-controlled strings.
    if (typeof req.query.q === 'string' && req.query.q.length > 256) {
        return res.status(400).json({success:false,error:'Search must contain at most 256 characters'});
    }
    const query =
        typeof req.query.q === "string"
            ? req.query.q.trim()
            : "";

    if (query.length < 2) {
        return res.status(400).json({
            success: false,
            error: "Search must contain at least 2 characters"
        });
    }

    const viewerId = req.user ? req.user.id : null;
    const search = `%${query}%`;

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
            if (cursor.length > 512 || !/^[A-Za-z0-9_+\/-]+={0,2}$/.test(cursor)) {
                throw new Error('Invalid cursor');
            }
            const decoded = JSON.parse(
                Buffer.from(cursor, "base64url").toString("utf8")
            );

            if (
                !decoded ||
                typeof decoded.t !== "string" ||
                typeof decoded.id !== "string" ||
                !isUuid(decoded.id) ||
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
        // Search only NORMAL public profiles.
        // Anonymous accounts must never appear as searchable identities.
        const peopleResult = await pool.query(
            `SELECT
                np.account_id,
                np.username,
                np.display_name,
                np.bio,
                (
    SELECT np.avatar_url
    FROM media_assets visibility_media
    WHERE visibility_media.id = np.avatar_media_id
      AND visibility_media.owner_account_id = np.account_id
      AND visibility_media.media_type = 'image'
      AND visibility_media.purpose = 'avatar'
      AND visibility_media.status = 'ready'
      AND visibility_media.deleted_at IS NULL
      AND (visibility_media.storage_provider IN ('local', 'r2') AND visibility_media.public_delivery_status = 'approved' AND visibility_media.public_delivery_approved_at IS NOT NULL)
) AS avatar_url,

                (
                    SELECT COUNT(*)::int
                    FROM follows f
                    WHERE f.followed_account_id = np.account_id
                ) AS followers,

                (
                    SELECT EXISTS (
                        SELECT 1
                        FROM follows f
                        WHERE f.follower_account_id = $2
                          AND f.followed_account_id = np.account_id
                    )
                ) AS is_following

             FROM normal_profiles np

             JOIN accounts a
                ON a.id = np.account_id

             WHERE a.status = 'active'
               AND (a.suspended_until IS NULL
                    OR a.suspended_until <= NOW())

               AND (
                   np.username ILIKE $1
                   OR np.display_name ILIKE $1
               )

               AND (
                   $2::uuid IS NULL
                   OR NOT EXISTS (
                       SELECT 1
                       FROM blocks b
                       WHERE
                           (
                               b.blocker_account_id = $2
                               AND b.blocked_account_id = np.account_id
                           )
                           OR
                           (
                               b.blocker_account_id = np.account_id
                               AND b.blocked_account_id = $2
                           )
                   )
               )

             ORDER BY
                CASE
                    WHEN LOWER(np.username) = LOWER($3)
                    THEN 0
                    ELSE 1
                END,
                np.username ASC

             LIMIT 20`,
            [
                search,
                viewerId,
                query
            ]
        );


        // Search post text.
        const postsResult = await pool.query(
            `SELECT
                p.id,
                ${postIdentity.policy.postMode} AS identity_mode,
                p.content,
                (
    SELECT p.media_url
    FROM media_assets visibility_media
    WHERE visibility_media.id = p.media_id
      AND visibility_media.owner_account_id = p.account_id
      AND visibility_media.media_type = 'image'
      AND visibility_media.purpose = 'post'
      AND visibility_media.status = 'ready'
      AND visibility_media.deleted_at IS NULL
      AND (visibility_media.storage_provider IN ('local', 'r2') AND visibility_media.public_delivery_status = 'approved' AND visibility_media.public_delivery_approved_at IS NOT NULL)
) AS media_url,
                p.media_id,
                COALESCE(np.is_private, FALSE) AS owner_is_private,
                p.created_at,
                to_char(
                    p.created_at AT TIME ZONE 'UTC',
                    'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
                ) AS cursor_created_at,
                p.expires_at,

                p.anonymous_alias_id,
                EXISTS (SELECT 1 FROM anonymous_aliases history_alias
                    WHERE history_alias.account_id = p.account_id AND history_alias.context_id = p.id) AS anonymous_context_exists,
                a.account_type,

                np.username,
                np.display_name,

                aa.public_alias,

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

             JOIN accounts a
                ON a.id = p.account_id

             LEFT JOIN normal_profiles np
                ON np.account_id = p.account_id

             LEFT JOIN anonymous_aliases aa
                ON aa.id = p.anonymous_alias_id
               AND aa.account_id = p.account_id AND aa.context_id = p.id

             WHERE a.status = 'active'
               AND (a.suspended_until IS NULL
                    OR a.suspended_until <= NOW())
               AND p.deleted_at IS NULL
               AND ${postIdentity.readablePostIdentitySQL}
               AND (p.expires_at IS NULL OR p.expires_at > NOW())
               AND (
                    COALESCE(np.is_private, FALSE) = FALSE
                    OR p.account_id = $2::uuid
                    OR EXISTS (
                        SELECT 1 FROM follows privacy_follow
                        WHERE privacy_follow.follower_account_id = $2::uuid
                          AND privacy_follow.followed_account_id = p.account_id
                    )
               )
               AND p.content ILIKE $1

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
                   $3::timestamptz IS NULL
                   OR (p.created_at, p.id) < ($3::timestamptz, $4::uuid)
               )

             ORDER BY p.created_at DESC, p.id DESC
             LIMIT $5`,
            [
                search,
                viewerId,
                cursorTime,
                cursorId,
                limit + 1
            ]
        );


        const people = peopleResult.rows.map(person => ({
            username: person.username,
            displayName: person.display_name,
            bio: person.bio,
            avatarUrl: person.avatar_url,
            followers: person.followers,
            isFollowing: person.is_following
        }));


        const hasMore = postsResult.rows.length > limit;

        const pageRows = hasMore
            ? postsResult.rows.slice(0, limit)
            : postsResult.rows;

        const posts = pageRows.filter(post => postIdentity.publicAuthor(post) !== null).map(post => ({
            id: post.id,
            content: post.content,
            ...postMediaFields(post, post.owner_is_private === true),
            createdAt: post.created_at,
            expiresAt: post.expires_at,

            likes: post.likes,
            dislikes: post.dislikes,
            commentCount: post.comment_count,
            myReaction: post.my_reaction,
            isSaved: post.is_saved,

            author: require("../services/postIdentity").publicAuthor(post)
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
            query,
            people,
            posts,
            pagination: {
                hasMore,
                nextCursor
            }
        });

    } catch (error) {
        logError('api.search',"Search error:", error);

        return res.status(500).json({
            success: false,
            error: "Could not complete search"
        });
    }
});


module.exports = router;
