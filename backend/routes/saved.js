
const {logError:logFailureSafely}=require('../services/safeErrorLog');
const postIdentity = require("../services/postIdentity");
const { approvedAvatarSQL } = require("../services/approvedAvatar");
const express = require("express");
const pool = require("../db");
const accountWriterTransaction = require("../services/accountWriterTransaction");
const { signedRead } = require("../services/readCapability");
const requireAuth = require("../middleware/auth");
const { postMediaFields } = require("../services/mediaPlaybackReference");
const { fromParam: requirePrivatePostByParam, fromReadableParam: requireReadablePost } = require("../middleware/privatePostVisibility");

const router = express.Router();
router.use(require("../services/postIdentity").identityResponseHeaders);


// Save a post
// POST /api/saved/:postId
router.post("/:postId", requireAuth, requirePrivatePostByParam,
    require("../middleware/privatePostVisibility").fromWritableParam, async (req, res) => {
    const { postId } = req.params;

    let rejection;
    const reject = (status, body) => { rejection = Object.assign(new Error("Save denied"), {status, body}); throw rejection; };
    try {
        const discovered = await pool.query("SELECT account_id FROM posts WHERE id = $1", [postId]);
        if (discovered.rowCount !== 1) return res.status(404).json({success:false,error:"Post not found or expired"});
        const ownerId = discovered.rows[0].account_id;
        const result = await accountWriterTransaction(pool, [req.user.id, ownerId], async client => {
        const postResult = await client.query(
            `SELECT id, account_id
             FROM posts
             WHERE id = $1
               AND deleted_at IS NULL
               AND (expires_at IS NULL OR expires_at > NOW())
             FOR SHARE`,
            [postId]
        );

        if (postResult.rowCount !== 1 || postResult.rows[0].account_id !== ownerId) {
            reject(404, {
                success: false,
                error: "Post not found or expired"
            });
        }
        const visibility = await signedRead(client, {user:req.user, operation:'visibility', postId, purpose:'interact'});
        if (visibility.outcome !== 'ok' || visibility.decision !== 'allow') {
            reject(404, {success:false,error:"Post not found or expired"});
        }

        const postOwnerId = postResult.rows[0].account_id;

        // Do not allow saving content across a block.
        if (postOwnerId !== req.user.id) {
            const blockResult = await client.query(
                `SELECT 1
                 FROM blocks
                 WHERE
                     (
                         blocker_account_id = $1
                         AND blocked_account_id = $2
                     )
                     OR
                     (
                         blocker_account_id = $2
                         AND blocked_account_id = $1
                     )
                 LIMIT 1`,
                [req.user.id, postOwnerId]
            );

            if (blockResult.rowCount > 0) {
                reject(403, {
                    success: false,
                    error: "You cannot save this post"
                });
            }
        }

        return client.query(
            `INSERT INTO saved_posts
                (account_id, post_id)
             VALUES ($1, $2)
             ON CONFLICT DO NOTHING
             RETURNING created_at`,
            [req.user.id, postId]
        );
        }, {user:req.user,allowRestricted:true});

        return res.json({
            success: true,
            saved: true,
            alreadySaved: result.rowCount === 0
        });

    } catch (error) {
        if (error === rejection) return res.status(error.status).json(error.body);
        if (error.code === 'SOCIAL_AUTHORIZATION_DENIED') return res.status(401).json({success:false,error:'Authorization expired'});
        logFailureSafely('api.route',"Save post error:", error);

        return res.status(500).json({
            success: false,
            error: "Could not save post"
        });
    }
});


// Remove a saved post
// DELETE /api/saved/:postId
router.delete("/:postId", requireAuth, async (req, res) => {
    const { postId } = req.params;

    try {
        const result = await accountWriterTransaction(pool, [req.user.id], client => client.query(
            `DELETE FROM saved_posts
             WHERE account_id = $1
               AND post_id = $2`,
            [req.user.id, postId]
        ), {user:req.user,allowRestricted:true});

        return res.json({
            success: true,
            saved: false,
            removed: result.rowCount > 0
        });

    } catch (error) {
        if (error.code === 'SOCIAL_AUTHORIZATION_DENIED') return res.status(401).json({success:false,error:'Authorization expired'});
        logFailureSafely('api.route',"Unsave post error:", error);

        return res.status(500).json({
            success: false,
            error: "Could not remove saved post"
        });
    }
});


// Check whether a post is saved
// GET /api/saved/:postId/status
router.get("/:postId/status", requireAuth, requireReadablePost, async (req, res) => {
    const { postId } = req.params;

    try {
        const result = await pool.query(
            `SELECT 1
             FROM saved_posts
             WHERE account_id = $1
               AND post_id = $2`,
            [req.user.id, postId]
        );

        return res.json({
            success: true,
            saved: result.rowCount > 0
        });

    } catch (error) {
        logFailureSafely('api.route',"Saved status error:", error);

        return res.status(500).json({
            success: false,
            error: "Could not check saved status"
        });
    }
});


// List the logged-in user's saved posts
// GET /api/saved
router.get("/", requireAuth, async (req, res) => {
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
        const result = await pool.query(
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
                p.expires_at,

                sp.created_at AS saved_at,

                to_char(
                    sp.created_at AT TIME ZONE 'UTC',
                    'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
                ) AS cursor_saved_at,

                p.anonymous_alias_id,
                EXISTS (SELECT 1 FROM anonymous_aliases history_alias
                    WHERE history_alias.account_id = p.account_id AND history_alias.context_id = p.id) AS anonymous_context_exists,
                a.account_type,
                np.username,
                np.display_name,
                ${approvedAvatarSQL('np')} AS author_avatar_url,
                aa.public_alias

             FROM saved_posts sp

             JOIN posts p
                ON p.id = sp.post_id

             JOIN accounts a
                ON a.id = p.account_id

             LEFT JOIN normal_profiles np
                ON np.account_id = p.account_id

             LEFT JOIN anonymous_aliases aa
                ON aa.id = p.anonymous_alias_id
               AND aa.account_id = p.account_id AND aa.context_id = p.id

             WHERE sp.account_id = $1
               AND (
                    COALESCE(np.is_private, FALSE) = FALSE
                    OR p.account_id = $1::uuid
                    OR EXISTS (
                        SELECT 1 FROM follows privacy_follow
                        WHERE privacy_follow.follower_account_id = $1::uuid
                          AND privacy_follow.followed_account_id = p.account_id
                    )
               )
               AND a.status = 'active'
               AND (a.suspended_until IS NULL
                    OR a.suspended_until <= NOW())
               AND p.deleted_at IS NULL
               AND ${postIdentity.readablePostIdentitySQL}
               AND (p.expires_at IS NULL OR p.expires_at > NOW())

               AND NOT EXISTS (
                   SELECT 1
                   FROM blocks b
                   WHERE
                       (
                           b.blocker_account_id = $1
                           AND b.blocked_account_id = p.account_id
                       )
                       OR
                       (
                           b.blocker_account_id = p.account_id
                           AND b.blocked_account_id = $1
                       )
               )

               AND (
                   $2::timestamptz IS NULL
                   OR (sp.created_at, sp.post_id)
                      < ($2::timestamptz, $3::uuid)
               )

             ORDER BY sp.created_at DESC, sp.post_id DESC
             LIMIT $4`,
            [
                req.user.id,
                cursorTime,
                cursorId,
                limit + 1
            ]
        );

        const hasMore = result.rows.length > limit;

        const pageRows = hasMore
            ? result.rows.slice(0, limit)
            : result.rows;

        const posts = pageRows.filter(post => postIdentity.publicAuthor(post) !== null).map(post => ({
            id: post.id,
            content: post.content,
            ...postMediaFields(post, post.owner_is_private === true),
            createdAt: post.created_at,
            expiresAt: post.expires_at,
            savedAt: post.saved_at,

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
                        t: lastRow.cursor_saved_at,
                        id: lastRow.id
                    })
                ).toString("base64url")
                : null;

        return res.json({
            success: true,
            posts,
            pagination: {
                hasMore,
                nextCursor
            }
        });

    } catch (error) {
        logFailureSafely('api.route',"Load saved posts error:", error);

        return res.status(500).json({
            success: false,
            error: "Could not load saved posts"
        });
    }
});

module.exports = router;
