const { logError } = require('../services/safeErrorLog');
const { postOptionsMessage, postMediaMessage } = require('../services/publicFailure');
const createRequest = require("../services/createRequestTransaction");
const postIdentity = require("../services/postIdentity");
const { approvedAvatarSQL } = require("../services/approvedAvatar");
const express = require("express");
const crypto = require("crypto");
const pool = require("../db");
const accountWriterTransaction = require("../services/accountWriterTransaction");
const acquireCommentV2AccountScopedGate = require("../services/commentV2AccountScopedGate");
const mediaPublicUrl = require("../services/mediaPublicUrl");
const { postMediaFields } = require("../services/mediaPlaybackReference");
const { getOrCreateAnonymousAlias } = require("../services/anonymousAlias");
const { publicAuthor } = require("../services/postIdentity");
const requireAuth = require("../middleware/auth");
const requireUnrestricted = require("../middleware/requireUnrestricted");
const optionalAuth = require("../middleware/optionalAuth");
const { fromParam: requirePrivatePostByParam } = require("../middleware/privatePostVisibility");
const { feedOrder, rankFeedPage } = require("../services/feedRanking");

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

router.post("/", requireAuth, requireUnrestricted, async (req, res) => {
    let options;
    try {
        options = require("../services/postOptions").resolvePostOptions(req.body, req.user.accountType);
    } catch (error) {
        return res.status(400).json({ success: false, error: postOptionsMessage(error) });
    }
    // No runtime flag enables mixed-mode creation in this preparation batch.
    if (req.user.accountType === "normal" && options.mode === "anonymous") {
        return res.status(503).json({ success: false, error: "Mixed-mode posting is not enabled" });
    }
    if (options.mode === "normal" && !require("../services/postIdentity").IDENTITY_SCHEMA_READY) {
        return res.status(503).json({ success: false, error: "Posting identity schema is not ready" });
    }
    const {
        content,
        mediaId = null,
        mediaUrl
    } = req.body;

    // Clients must reference uploaded Basubasa media by ID.
    // Arbitrary external media URLs are no longer accepted.
    if (mediaUrl !== undefined) {
        return res.status(400).json({
            success: false,
            error: "Use mediaId instead of mediaUrl"
        });
    }

    if (mediaId !== null && !isUuid(mediaId)) {
        return res.status(400).json({
            success: false,
            error: "Invalid mediaId"
        });
    }

    // Text is optional when the post has a photo (photo-only / meme posts); a post needs text, a photo, or both.
    if (typeof content !== "string" || (!content.trim() && mediaId === null)) {
        return res.status(400).json({
            success: false,
            error: "Write something or add a photo"
        });
    }

    if (content.length > 5000) {
        return res.status(400).json({
            success: false,
            error: "Post cannot exceed 5000 characters"
        });
    }

    let rejection;
    const reject = (status, body) => { rejection = Object.assign(new Error(body.error), { status, body }); throw rejection; };
    try {
        const request = createRequest.prepare(req, 'post_create', [req.user.accountType, options.mode, options.lifetime, content.trim(), mediaId?.toLowerCase() ?? null]);
        const payload = await createRequest.run(pool, [req.user.id], async client => {
            let anonymousAliasId = null;
            let publicAlias = null;
            let resolvedMediaUrl = null;
            let normalProfile = null;

            if (options.mode === "normal") {
                const profile = await client.query("SELECT username, display_name FROM normal_profiles WHERE account_id = $1", [req.user.id]);
                if (!profile.rowCount) {
                    return reject(400, { success: false, error: "Normal profile required" });
                }
                normalProfile = profile.rows[0];
            }

            // The post ID is also the anonymous conversation context ID.
            const postId = crypto.randomUUID();

            if (mediaId !== null) {
                await require("../services/postMediaIdentity").assertPostMediaIdentity(
                    client, mediaId, postId, options.mode === "anonymous", req.user.id
                );
                const mediaResult = await client.query(
                    `SELECT id, object_key, storage_provider
                     FROM media_assets
                     WHERE id = $1
                       AND owner_account_id = $2
                       AND media_type = 'image'
                       AND purpose = 'post'
                       AND status = 'ready'
                       AND deleted_at IS NULL
                       AND storage_provider IN ('local', 'r2')
                       -- Moderator-rejected/revoked media is never attachable,
                       -- whichever storage backend holds it.
                       AND public_delivery_status IN ('pending', 'approved')
                     LIMIT 1`,
                    [mediaId, req.user.id]
                );

                if (mediaResult.rowCount === 0) {
                    return reject(400, {
                        success: false,
                        error: "Media does not exist or cannot be used"
                    });
                }

                resolvedMediaUrl = mediaPublicUrl(mediaResult.rows[0]);
            }

            if (options.mode === "anonymous") {
                // A new anonymous post begins a context identified by the post ID.
                const alias = await getOrCreateAnonymousAlias(
                    client,
                    req.user.id,
                    postId
                );

                anonymousAliasId = alias.id;
                publicAlias = alias.publicAlias;
            }

            const author = publicAuthor({
                account_type: req.user.accountType,
                identity_mode: options.mode,
                anonymous_alias_id: anonymousAliasId,
                public_alias: publicAlias,
                username: normalProfile ? normalProfile.username : undefined,
                display_name: normalProfile ? normalProfile.display_name : undefined
            });
            if (!author) throw new Error(options.mode === "normal" ? "Normal identity unavailable" : "Anonymous identity unavailable");
            const identityWrite = postIdentity.identityInsert("post", options.mode);

            const postResult = await client.query(
                `INSERT INTO posts
                    (
                        id,
                        account_id,
                        anonymous_alias_id,
                        content,
                        media_id,
                        media_url,
                        expires_at${identityWrite.column}
                    )
                 VALUES ($1, $2, $3, $4, $5, $6,
                    CASE WHEN $7::integer IS NULL THEN NULL
                         ELSE CURRENT_TIMESTAMP + $7::integer * INTERVAL '1 hour' END${identityWrite.value})
                 RETURNING
                    id,
                    content,
                    media_id,
                    media_url,
                    created_at,
                    expires_at`,
                [
                    postId,
                    req.user.id,
                    anonymousAliasId,
                    content.trim(),
                    mediaId,
                    resolvedMediaUrl,
                    options.lifetimeHours
                ]
            );

            const post = postResult.rows[0];
            post.anonymous_alias_id = anonymousAliasId;
            post.identity_validated = true;
            const privacy = await client.query(
                "SELECT is_private FROM normal_profiles WHERE account_id = $1",
                [req.user.id]
            );
            post.owner_is_private = privacy.rows[0]?.is_private === true;

            return {
                success: true,
                post: {
                    id: post.id,
                    content: post.content,
                    mediaId: post.media_id,
                    ...postMediaFields(post, post.owner_is_private === true),
                    createdAt: post.created_at,
                    expiresAt: post.expires_at,
                    author
                }
            };
        }, { user: req.user }, request);
        return res.status(payload.replayed ? 200 : 201).json(payload);

    } catch (error) {
        if (createRequest.respondError(res, error)) return;
        if (error === rejection) return res.status(rejection.status).json(rejection.body);
        if (error.code === 'SOCIAL_AUTHORIZATION_DENIED') return res.status(401).json({ success: false, error: 'Mutation authorization is no longer valid' });

        if (error.code === "POST_MEDIA_IDENTITY_CONFLICT" || error.code === "POST_MEDIA_UNAVAILABLE") {
            return res.status(error.code === "POST_MEDIA_IDENTITY_CONFLICT" ? 409 : 400)
                .json({ success: false, error: postMediaMessage(error) });
        }

        logError('api.posts', "Create post error:", error);

        return res.status(500).json({
            success: false,
            error: "Could not create post"
        });
    }
});
// Edit post
// PATCH /api/posts/:postId
router.patch("/:postId", requireAuth, async (req, res) => {
    const { postId } = req.params;
    if (!isUuid(postId)) {
        return res.status(400).json({ success: false, error: "Invalid post ID" });
    }

    const { content, mediaId, postingMode } = req.body || {};

    if (postingMode !== undefined && req.user.accountType === "anonymous" && postingMode === "normal") {
        return res.status(400).json({ success: false, error: "Anonymous accounts cannot switch posts to normal mode" });
    }

    if (content !== undefined && typeof content !== "string") {
        return res.status(400).json({ success: false, error: "Post content cannot be empty" });
    }

    if (typeof content === "string" && content.length > 5000) {
        return res.status(400).json({ success: false, error: "Post cannot exceed 5000 characters" });
    }

    try {
        const payload = await accountWriterTransaction(pool, [req.user.id], async client => {
            const existing = await client.query(
                `SELECT p.anonymous_alias_id, p.media_id, p.content, p.account_id
                 FROM posts p
                 WHERE p.id = $1 AND p.account_id = $2 AND p.deleted_at IS NULL
                 FOR NO KEY UPDATE`,
                [postId, req.user.id]
            );

            if (existing.rowCount === 0) {
                const err = new Error("Post not found or you do not own it");
                err.status = 404;
                throw err;
            }

            const post = existing.rows[0];

            if (mediaId !== undefined) {
                // Media is immutable after creation: adding, removing or replacing it is a
                // conflict (an attachment request on a media-free Post was silently ignored).
                if (mediaId !== (post.media_id ?? null)) {
                    const conflictErr = new Error("Post media attachment is immutable");
                    conflictErr.code = "POST_MEDIA_IDENTITY_CONFLICT";
                    conflictErr.status = 409;
                    throw conflictErr;
                }
            }

            const newContent = content !== undefined ? content.trim() : post.content;
            // Empty text is allowed only on a photo post (the photo stays); a text-only post cannot be emptied.
            if (!newContent && !post.media_id) {
                const emptyErr = new Error("Post content cannot be empty");
                emptyErr.status = 400;
                throw emptyErr;
            }
            const updated = await client.query(
                `UPDATE posts
                 SET content = $1
                 WHERE id = $2 AND account_id = $3 AND deleted_at IS NULL
                 RETURNING id, content, media_id`,
                [newContent, postId, req.user.id]
            );

            return {
                success: true,
                post: updated.rows[0]
            };
        }, { user: req.user });

        return res.json(payload);
    } catch (error) {
        if (error.code === 'SOCIAL_AUTHORIZATION_DENIED') {
            return res.status(401).json({ success: false, error: 'Mutation authorization is no longer valid' });
        }
        if (error.code === "POST_MEDIA_IDENTITY_CONFLICT" || error.status === 409) {
            return res.status(409).json({ success: false, error: postMediaMessage(error) });
        }
        if (error.status === 404) {
            return res.status(404).json({ success: false, error: "Post not found or you do not own it" });
        }
        if (error.status === 400) {
            return res.status(400).json({ success: false, error: "Post content cannot be empty" });
        }
        logError('api.posts', "Update post error:", error);
        return res.status(500).json({ success: false, error: "Could not update post" });
    }
});

// Delete your own post
// DELETE /api/posts/:postId
router.delete("/:postId", requireAuth, async (req, res) => {
    const { postId } = req.params;

    try {
        const result = await accountWriterTransaction(pool, [req.user.id], client => client.query(
            `UPDATE posts
             SET deleted_at = NOW()
             WHERE id = $1
               AND account_id = $2
               AND deleted_at IS NULL
             RETURNING id`,
            [postId, req.user.id]
        ));

        if (result.rowCount === 0) {
            return res.status(404).json({
                success: false,
                error: "Post not found or you do not own it"
            });
        }

        return res.json({
            success: true,
            deleted: true
        });

    } catch (error) {
        logError('api.posts', "Delete post error:", error);

        return res.status(500).json({
            success: false,
            error: "Could not delete post"
        });
    }
});
// Get posts from accounts the logged-in user follows
// GET /api/posts/following
router.get("/following", requireAuth, async (req, res) => {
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
                COALESCE(np.is_private, FALSE) AS owner_is_private,
                p.created_at,
                to_char(
                    p.created_at AT TIME ZONE 'UTC',
                    'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
                ) AS cursor_created_at,
                p.expires_at,

                a.account_type,
                np.username,
                np.display_name,
                ${approvedAvatarSQL('np')} AS author_avatar_url,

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
                   AND r.account_id = $1
                 LIMIT 1) AS my_reaction,

                EXISTS (
                    SELECT 1
                    FROM saved_posts sp
                    WHERE sp.post_id = p.id
                      AND sp.account_id = $1
                ) AS is_saved

             FROM follows f

             JOIN posts p
                ON p.account_id = f.followed_account_id

             JOIN normal_profiles np
                ON np.account_id = p.account_id
             JOIN accounts a ON a.id = p.account_id
             LEFT JOIN media_assets m ON m.id = p.media_id

             WHERE f.follower_account_id = $1
               AND p.anonymous_alias_id IS NULL
               AND ${postIdentity.policy.normalPost}
               AND ${postIdentity.IDENTITY_SCHEMA_READY ? "TRUE" : `NOT EXISTS (SELECT 1 FROM anonymous_aliases history_alias
                   WHERE history_alias.account_id = p.account_id AND history_alias.context_id = p.id)`}
               AND a.account_type = 'normal'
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
                    OR (p.created_at, p.id) < ($2::timestamptz, $3::uuid)
                )

                ORDER BY p.created_at DESC, p.id DESC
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

            likes: post.likes,
            dislikes: post.dislikes,
            commentCount: post.comment_count,
            myReaction: post.my_reaction,
            isSaved: post.is_saved,

            author: {
                type: "normal",
                username: post.username,
                displayName: post.display_name
            }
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
            posts,
            pagination: {
                hasMore,
                nextCursor
            }
        });

    } catch (error) {
        logError('api.posts', "Following feed error:", error);

        return res.status(500).json({
            success: false,
            error: "Could not load following feed"
        });
    }
});
// Get one post
// GET /api/posts/:postId
router.get("/:postId", optionalAuth, requirePrivatePostByParam, async (req, res) => {
    const { postId } = req.params;

    try {
        const result = await pool.query(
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
                COALESCE(np.is_private, FALSE) AS owner_is_private,
                p.created_at,
                p.expires_at,
                p.account_id,
                p.anonymous_alias_id,
                EXISTS (SELECT 1 FROM anonymous_aliases history_alias
                    WHERE history_alias.account_id = p.account_id AND history_alias.context_id = p.id) AS anonymous_context_exists,
                a.account_type,
                np.username,
                np.display_name,
                ${approvedAvatarSQL('np')} AS author_avatar_url,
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
             LEFT JOIN media_assets m ON m.id = p.media_id

             LEFT JOIN normal_profiles np
                ON np.account_id = p.account_id

             LEFT JOIN anonymous_aliases aa
                ON aa.id = p.anonymous_alias_id
               AND aa.account_id = p.account_id AND aa.context_id = p.id

             WHERE p.id = $1
               AND a.status = 'active'
               AND (a.suspended_until IS NULL
                    OR a.suspended_until <= NOW())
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
                    COALESCE(np.is_private, FALSE) = FALSE
                    OR p.account_id = $2::uuid
                    OR EXISTS (
                        SELECT 1 FROM follows privacy_follow
                        WHERE privacy_follow.follower_account_id = $2::uuid
                          AND privacy_follow.followed_account_id = p.account_id
                    )
               )
             LIMIT 1`,
            [
                postId,
                req.user ? req.user.id : null
            ]
        );

        if (result.rowCount === 0) {
            return res.status(404).json({
                success: false,
                error: "Post not found"
            });
        }

        const post = result.rows[0];
        if (!publicAuthor(post)) return res.status(404).json({ success: false, error: "Post not found" });

        return res.json({
            success: true,
            post: {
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

                author: publicAuthor(post)
            }
        });

    } catch (error) {
        logError('api.posts', "Get post error:", error);

        return res.status(500).json({
            success: false,
            error: "Could not load post"
        });
    }
});
router.get("/", optionalAuth, async (req, res) => {
    let order;
    try { order = feedOrder(req.query.order); } catch {
        return res.status(400).json({ success: false, error: "Invalid feed order" });
    }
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
                Number.isNaN(Date.parse(decoded.t)) ||
                (decoded.order === undefined ? "recent" : decoded.order) !== order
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
                ${approvedAvatarSQL('np')} AS author_avatar_url,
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

${order === "recommended" ? `EXISTS (SELECT 1 FROM follows ranking_follow
    WHERE ranking_follow.follower_account_id = $1::uuid
      AND ranking_follow.followed_account_id = p.account_id)` : "FALSE"} AS is_followed,

(SELECT r.reaction
 FROM reactions r
 WHERE r.post_id = p.id
   AND r.account_id = $1
 LIMIT 1) AS my_reaction,

EXISTS (
    SELECT 1
    FROM saved_posts sp
    WHERE sp.post_id = p.id
      AND sp.account_id = $1
) AS is_saved
             FROM posts p
             JOIN accounts a ON a.id = p.account_id
             LEFT JOIN media_assets m ON m.id = p.media_id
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
    $1::uuid IS NULL
    OR NOT EXISTS (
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
)
             AND (
    $2::timestamptz IS NULL
    OR (p.created_at, p.id) < ($2::timestamptz, $3::uuid)
)

AND (
                    COALESCE(np.is_private, FALSE) = FALSE
                    OR p.account_id = $1::uuid
                    OR EXISTS (
                        SELECT 1 FROM follows privacy_follow
                        WHERE privacy_follow.follower_account_id = $1::uuid
                          AND privacy_follow.followed_account_id = p.account_id
                    )
               )
ORDER BY p.created_at DESC, p.id DESC
LIMIT $4`,
            [
                req.user ? req.user.id : null,
                cursorTime,
                cursorId,
                limit + 1
            ]
        );

        const hasMore = result.rows.length > limit;

        const pageRows = hasMore
            ? result.rows.slice(0, limit)
            : result.rows;

        const eligibleRows = pageRows.filter(post => postIdentity.publicAuthor(post) !== null);
        const posts = (order === "recommended" ? rankFeedPage(eligibleRows) : eligibleRows).map(post => ({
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
            author: publicAuthor(post)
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
                        id: lastRow.id,
                        ...(order === "recommended" ? { order } : {})
                    })
                ).toString("base64url")
                : null;

        res.set('Cache-Control', 'private, no-store');
        res.set('Vary', 'Authorization');
        return res.json({
            success: true,
            order,
            posts,
            pagination: {
                hasMore,
                nextCursor
            }
        });
    } catch (error) {
        logError('api.posts', "Feed error:", error);

        return res.status(500).json({
            success: false,
            error: "Could not load feed"
        });
    }
});

module.exports = router;
