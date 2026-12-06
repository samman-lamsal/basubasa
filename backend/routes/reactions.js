
const {logError:logFailureSafely}=require('../services/safeErrorLog');
const express = require("express");
const postIdentity = require("../services/postIdentity");
const pool = require("../db");
const accountWriterTransaction = require("../services/accountWriterTransaction");
const { signedRead } = require("../services/readCapability");
const { getOrCreateAnonymousAlias } = require("../services/anonymousAlias");
const requireAuth = require("../middleware/auth");
const requireUnrestricted = require("../middleware/requireUnrestricted");
const optionalAuth = require("../middleware/optionalAuth");
const { fromParam: requirePrivatePostByParam, fromBody: requirePrivatePostByBody, fromReadableParam: requireReadablePost } = require("../middleware/privatePostVisibility");

const router = express.Router();
router.use(require("../services/postIdentity").identityResponseHeaders);
/*
 * Add or change a reaction.
 * One account can have only one reaction per post.
 *
 * POST /api/reactions
 * {
 *   "postId": "...",
 *   "reaction": "like"
 * }
 */
router.post("/", requireAuth, requireUnrestricted, requirePrivatePostByBody,
    require("../middleware/privatePostVisibility").fromReadableBody, async (req, res) => {
    const { postId, reaction } = req.body || {};

    if (!postId) {
        return res.status(400).json({
            success: false,
            error: "Post ID is required"
        });
    }

    if (!["like", "dislike"].includes(reaction)) {
        return res.status(400).json({
            success: false,
            error: "Reaction must be like or dislike"
        });
    }

    let rejection;
    const reject = (status, body) => { rejection = Object.assign(new Error("Reaction denied"), {status, body}); throw rejection; };
    try {
        // Discovery fixes the complete lock set; it is not authorization.
        const discovered = await pool.query("SELECT account_id FROM posts WHERE id = $1", [postId]);
        if (discovered.rowCount !== 1) return res.status(404).json({success:false,error:"Post not found or expired"});
        const ownerId = discovered.rows[0].account_id;
        const response = await accountWriterTransaction(pool, [req.user.id, ownerId], async client => {
        // Make sure the post exists and has not expired/deleted.
        const postResult = await client.query(
            `SELECT id, account_id, anonymous_alias_id, ${postIdentity.policy.postMode} AS identity_mode
             FROM posts p
             WHERE id = $1
               AND ${postIdentity.readablePostIdentitySQL}
               AND deleted_at IS NULL
               AND (expires_at IS NULL OR expires_at > NOW())
             FOR UPDATE`,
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
let anonymousAliasId = null;

const anonymousOwner = postOwnerId === req.user.id &&
    (postResult.rows[0].identity_mode === "anonymous" ||
     (!postIdentity.IDENTITY_SCHEMA_READY && postResult.rows[0].anonymous_alias_id != null));
if (req.user.accountType === "anonymous" || anonymousOwner) {
    const alias = await getOrCreateAnonymousAlias(
        client,
        req.user.id,
        postId
    );

    anonymousAliasId = alias.id;
    if (anonymousOwner && anonymousAliasId !== postResult.rows[0].anonymous_alias_id) {
        throw new Error("Anonymous context unavailable");
    }
    if (!postIdentity.publicAuthor({
        account_type: req.user.accountType,
        anonymous_alias_id: alias.id, public_alias: alias.publicAlias
    })) throw new Error("Anonymous identity unavailable");
}
const actorMode = postIdentity.freshActorMode(req.user.accountType, anonymousAliasId, anonymousOwner);
const notificationWrite = postIdentity.identityInsert("notification", actorMode);

// Do not allow reactions if either account blocked the other.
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
            error: "You cannot interact with this user"
        });
    }
}

        /*
         * Insert the reaction.
         * If this account already reacted to this post,
         * update the existing reaction instead.
         */
const existingReaction = await client.query(
    `SELECT reaction
     FROM reactions
     WHERE account_id = $1
       AND post_id = $2`,
    [req.user.id, postId]
);

const previousReaction =
    existingReaction.rowCount > 0
        ? existingReaction.rows[0].reaction
        : null;
        const result = await client.query(
            `INSERT INTO reactions
                (account_id, post_id, reaction)
             VALUES ($1, $2, $3)
             ON CONFLICT (account_id, post_id)
             DO UPDATE SET
                reaction = EXCLUDED.reaction,
                created_at = NOW()
             RETURNING post_id, reaction, created_at`,
            [req.user.id, postId, reaction]
        );
// Notify the post owner only when the reaction actually changes.
if (
    postOwnerId !== req.user.id &&
    previousReaction !== reaction
) {
    // Remove the previous Like/Dislike notification from this same user
    // for this same post, so switching Like -> Dislike does not create
    // duplicate reaction notifications.
    await client.query(
        `DELETE FROM notifications
         WHERE recipient_account_id = $1
           AND actor_account_id = $2
           AND post_id = $3
           AND type IN ('like', 'dislike')`,
        [postOwnerId, req.user.id, postId]
    );

    await client.query(
        `INSERT INTO notifications
            (
                recipient_account_id,
                actor_account_id,
  actor_anonymous_alias_id,
                type,
                post_id${notificationWrite.column}
            )
         VALUES ($1, $2, $3, $4, $5${notificationWrite.value})`,
        [
            postOwnerId,
            req.user.id,
anonymousAliasId,
            reaction,
            postId
        ]
    );
}
        return {
            success: true,
            reaction: {
                postId: result.rows[0].post_id,
                type: result.rows[0].reaction,
                createdAt: result.rows[0].created_at
            }
        };
        }, {user:req.user});
        return res.json(response);

    } catch (error) {
        if (error === rejection) return res.status(error.status).json(error.body);
        if (error.code === 'SOCIAL_AUTHORIZATION_DENIED') return res.status(401).json({success:false,error:'Authorization expired'});
        logFailureSafely('api.route',"Reaction error:", error);

        return res.status(500).json({
            success: false,
            error: "Could not save reaction"
        });
    }
});


/*
 * Remove the logged-in user's reaction.
 *
 * DELETE /api/reactions/:postId
 */
router.delete("/:postId", requireAuth, async (req, res) => {
    const { postId } = req.params;

    try {
        const removed = await accountWriterTransaction(pool, [req.user.id], async client => {
        const result = await client.query(
            `DELETE FROM reactions
             WHERE account_id = $1
               AND post_id = $2
             RETURNING post_id`,
            [req.user.id, postId]
        );
// Remove the old Like/Dislike notification too.
await client.query(
    `DELETE FROM notifications
     WHERE actor_account_id = $1
       AND post_id = $2
       AND type IN ('like', 'dislike')`,
    [req.user.id, postId]
);
        return result.rowCount > 0;
        }, {user:req.user,allowRestricted:true});

        return res.json({
            success: true,
            removed
        });

    } catch (error) {
        if (error.code === 'SOCIAL_AUTHORIZATION_DENIED') return res.status(401).json({success:false,error:'Authorization expired'});
        logFailureSafely('api.route',"Remove reaction error:", error);

        return res.status(500).json({
            success: false,
            error: "Could not remove reaction"
        });
    }
});


/*
 * Public reaction counts for a post.
 *
 * GET /api/reactions/:postId
 */
router.get("/:postId", optionalAuth, requireReadablePost, async (req, res) => {
    const { postId } = req.params;

    try {
        const result = await pool.query(
            `SELECT
                COUNT(*) FILTER (WHERE reaction = 'like')::int AS likes,
                COUNT(*) FILTER (WHERE reaction = 'dislike')::int AS dislikes
             FROM reactions
             WHERE post_id = $1`,
            [postId]
        );

        return res.json({
            success: true,
            postId,
            likes: result.rows[0].likes,
            dislikes: result.rows[0].dislikes
        });

    } catch (error) {
        logFailureSafely('api.route',"Load reactions error:", error);

        return res.status(500).json({
            success: false,
            error: "Could not load reactions"
        });
    }
});

module.exports = router;
