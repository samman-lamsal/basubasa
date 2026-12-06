
const {logError:logFailureSafely}=require('../services/safeErrorLog');
const { signedRead } = require('../services/readCapability');
const postIdentity = require("../services/postIdentity");
const { signedMutation } = require("../services/commentMutationProof");
const requireSessionBoundMutation = require("../middleware/requireSessionBoundMutation");
const { approvedAvatarSQL } = require("../services/approvedAvatar");
const express = require("express");
const pool = require("../db");
const accountWriterTransaction = require("../services/accountWriterTransaction");
const requireAuth = require("../middleware/auth");
const requireUnrestricted = require("../middleware/requireUnrestricted");
const optionalAuth = require("../middleware/optionalAuth");
const { fromParam: requirePrivatePostByParam, fromBody: requirePrivatePostByBody, fromReadableParam: requireReadablePost } = require("../middleware/privatePostVisibility");

const router = express.Router();
const COMMENT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
router.use(require("../services/postIdentity").identityResponseHeaders);

// V2 is unreachable until BOTH source-level review fences are enabled.
// Closed-gate behavior remains the original V1 handler with identical middleware.
const identityReadiness=require('../services/identitySchemaReadiness');
const createCommentHandler=(identityReadiness.IDENTITY_SCHEMA_READY === true &&
    identityReadiness.IDENTITY_WRITERS_READY === true)
    ? require('../services/createCommentV2') : require('../services/createComment');
router.post("/", requireAuth, requireSessionBoundMutation, requireUnrestricted, requirePrivatePostByBody,
    require("../middleware/privatePostVisibility").fromReadableBody, createCommentHandler);
// Get all comments and replies for a post
// Edit your own comment
// PATCH /api/comments/:commentId
router.patch("/:commentId", requireAuth, requireSessionBoundMutation, requireUnrestricted, async (req, res) => {
    const { commentId } = req.params;
    if (typeof commentId !== "string" || !COMMENT_ID_RE.test(commentId)) {
        return res.status(400).json({success:false,error:"Invalid comment ID"});
    }
    const { content } = req.body;

    if (
        typeof content !== "string" ||
        !content.trim()
    ) {
        return res.status(400).json({
            success: false,
            error: "Comment content cannot be empty"
        });
    }

    if (content.trim().length > 3000) {
        return res.status(400).json({
            success: false,
            error: "Comment cannot exceed 3000 characters"
        });
    }

    try {
        // Database independently validates the signed, short-lived actor proof,
        // auth_version, comment ownership and post state. No table UPDATE grant.
        const cleaned = content.trim();
        const proof = signedMutation(req.user, "edit", commentId, cleaned);
        const result = await pool.query(
            `SELECT * FROM public.basubasa_comment_edit_v2(
                $1::uuid,$2::uuid,$3::uuid,$4::integer,$5::text,$6::bigint,$7::text
             )`,
            [commentId, req.user.id, req.user.sessionId, req.user.authVersion,
             cleaned, proof.expiresAt, proof.signature]
        );

        if (result.rowCount === 0) {
            return res.status(404).json({
                success: false,
                error: "Comment not found or you do not own it"
            });
        }

        const comment = result.rows[0];

        return res.json({
            success: true,
            comment: {
                id: comment.id,
                postId: comment.post_id,
                parentCommentId: comment.parent_comment_id,
                content: comment.content,
                createdAt: comment.created_at
            }
        });

    } catch (error) {
        logFailureSafely('api.route',"Edit comment error:", error);

        return res.status(500).json({
            success: false,
            error: "Could not edit comment"
        });
    }
});
// Delete your own comment
// DELETE /api/comments/:commentId
router.delete("/:commentId", requireAuth, requireSessionBoundMutation, async (req, res) => {
    const { commentId } = req.params;
    if (typeof commentId !== "string" || !COMMENT_ID_RE.test(commentId)) {
        return res.status(400).json({success:false,error:"Invalid comment ID"});
    }

    const notFound = new Error('Comment not found');
    try {
        // The signed gateway remains the authorization/ownership boundary.
        // Reuse transaction disposal without adding direct table privileges.
        await accountWriterTransaction(pool, [req.user.id], async client => {
        const proof = signedMutation(req.user, "delete", commentId, "");
        const deleted = await client.query(
            `SELECT public.basubasa_comment_delete_v2(
                $1::uuid,$2::uuid,$3::uuid,$4::integer,$5::bigint,$6::text
             ) AS deleted`,
            [commentId, req.user.id, req.user.sessionId, req.user.authVersion,
             proof.expiresAt, proof.signature]
        );
        if (deleted.rowCount !== 1 || deleted.rows[0].deleted !== true) throw notFound;
        return deleted;
        });

        return res.json({
            success: true,
            deleted: true
        });

    } catch (error) {
        if (error === notFound) return res.status(404).json({success:false,error:'Comment not found or you do not own it'});
        logFailureSafely('api.route',"Delete comment error:", error);

        return res.status(500).json({
            success: false,
            error: "Could not delete comment"
        });

    }
});
router.get("/:postId", optionalAuth, requireReadablePost, async (req, res) => {
    const { postId } = req.params;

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
                !require("../services/accessTokenPolicy").isUuid(decoded.id) ||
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
        const page=await signedRead(pool,{user:req.user||null,operation:'comments',postId,purpose:'read',cursorTime,cursorId,limit:limit+1});
        if(page.outcome==='invalid')return res.status(req.user?401:404).json({success:false,error:'Comments unavailable'});
        if(page.decision!=='allow')return res.status(404).json({success:false,error:'Post not found'});
        if(!Array.isArray(page.rows)||page.rows.length>limit+1)throw Error('Invalid comment page');
        const result={rows:page.rows};

        const hasMore = result.rows.length > limit;

        const pageRows = hasMore
            ? result.rows.slice(0, limit)
            : result.rows;

        const comments = pageRows.filter(comment => postIdentity.publicAuthor(comment) !== null).map(comment => ({
            id: comment.id,
            postId: comment.post_id,
            parentCommentId: comment.parent_comment_id,
            content: comment.content,
            createdAt: comment.created_at,

            author: require("../services/postIdentity").publicAuthor(comment)
        }));

        // Approved profile pictures for NAMED commenters only (anonymous authors carry no username, so they are never
        // looked up). Same approved-only rule as posts; a failure here just leaves initials.
        const names = [...new Set(comments.map(c => c.author && c.author.type === "normal" ? c.author.username : null).filter(Boolean))];
        if (names.length) {
            try {
                const av = await pool.query(
                    `SELECT np.username, ${approvedAvatarSQL('np')} AS avatar_url FROM normal_profiles np WHERE np.username = ANY($1::text[])`,
                    [names]);
                const byName = new Map(av.rows.map(r => [r.username, r.avatar_url]));
                for (const c of comments) if (c.author && c.author.type === "normal") c.author.avatarUrl = byName.get(c.author.username) ?? null;
            } catch (e) { logFailureSafely('api.route', 'Comment avatar lookup error:', e.code || 'error'); }
        }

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
            comments,
            pagination: {
                hasMore,
                nextCursor
            }
        });

    } catch (error) {
        logFailureSafely('api.route',"Load comments error:", error);

        return res.status(500).json({
            success: false,
            error: "Could not load comments"
        });
    }
});
module.exports = router;
