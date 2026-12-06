
const {logError:logFailureSafely}=require('../services/safeErrorLog');
const express = require("express");
const pool = require("../db");
const requireAuth = require("../middleware/auth");
const {submitReportAtomic}=require("../services/reportCreationTransaction");

const router = express.Router();

function isUuid(value) {
    return (
        typeof value === "string" &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
            value
        )
    );
}

const securityHeaders = (req, res, next) => {
    res.set({
        'Cache-Control': 'private, no-store',
        'Vary': 'Authorization',
        'X-Content-Type-Options': 'nosniff'
    });
    next();
};

if (typeof router.use === 'function') {
    router.use(securityHeaders);
}

/*
 * Report exactly one content target.
 *
 * POST /api/reports
 *
 * Supported targets:
 * - postId
 * - commentId
 * - reelId
 * - reelCommentId
 */
router.post("/", requireAuth, async (req, res) => {
    const {
        postId = null,
        commentId = null,
        reelId = null,
        reelCommentId = null,
        reason,
        details = null
    } = req.body || {};

    /*
     * Exactly one content target must be supplied.
     */
    const targets = [
        postId,
        commentId,
        reelId,
        reelCommentId
    ].filter(Boolean);

    if (targets.length !== 1) {
        return res.status(400).json({
            success: false,
            error:
                "Report exactly one post, comment, Reel, or Reel comment"
        });
    }


    /*
     * Avoid malformed UUIDs reaching PostgreSQL.
     */
    for (const [name, value] of [
        ["postId", postId],
        ["commentId", commentId],
        ["reelId", reelId],
        ["reelCommentId", reelCommentId]
    ]) {
        if (value !== null && !isUuid(value)) {
            return res.status(400).json({
                success: false,
                error: `Invalid ${name}`
            });
        }
    }


    if (
        typeof reason !== "string" ||
        !reason.trim() ||
        reason.trim().length > 40
    ) {
        return res.status(400).json({
            success: false,
            error:
                "Report reason is required and cannot exceed 40 characters"
        });
    }


    if (
        details !== null &&
        (
            typeof details !== "string" ||
            details.length > 2000
        )
    ) {
        return res.status(400).json({
            success: false,
            error:
                "Report details cannot exceed 2000 characters"
        });
    }


    try {
        const outcome = await submitReportAtomic(pool, req.user.id, {
            postId, commentId, reelId, reelCommentId,
            reason: reason.trim().toLowerCase(),
            details: details === null || details.trim() === "" ? null : details.trim()
        }, req.user);
        if(outcome.kind==='missingReporter') return res.status(401).json({
            success:false,error:'Account no longer available'
        });
        if(outcome.kind==='missing') return res.status(404).json({
            success:false,error:postId?'Post not found or expired':commentId?'Comment not found':
                reelId?'Reel not found':'Reel comment not found'
        });
        if(outcome.kind==='duplicate') return res.status(409).json({
            success:false,error:'You already reported this content'
        });
        const report=outcome.report;
        return res.status(201).json({
            success:true,report:{
                id:report.id,postId:report.post_id,commentId:report.comment_id,
                reelId:report.reel_id,reelCommentId:report.reel_comment_id,
                reason:report.reason,details:report.details,
                status:report.status,createdAt:report.created_at
            }
        });
    } catch(error) {
        if(error.code==='SOCIAL_AUTHORIZATION_DENIED')return res.status(401).json({success:false,error:'Mutation authorization is no longer valid'});
        logFailureSafely('api.route','Create report error:',error);
        return res.status(500).json({success:false,error:'Could not submit report'});
    }
});

if (typeof router.get === 'function') {
    /*
     * List current user's submitted reports and their resolution status.
     * GET /api/reports/mine
     */
    router.get('/mine', requireAuth, async (req, res) => {
        const allowedStatuses = new Set([
            'pending',
            'reviewing',
            'resolved',
            'dismissed'
        ]);

        const status =
            typeof req.query?.status === 'string'
                ? req.query.status.trim().toLowerCase()
                : 'all';

        if (status !== 'all' && !allowedStatuses.has(status)) {
            return res.status(400).json({
                success: false,
                error: 'Invalid report status'
            });
        }

        const requestedLimit = Number(req.query?.limit || 20);
        const limit =
            Number.isInteger(requestedLimit) &&
            requestedLimit >= 1 &&
            requestedLimit <= 50
                ? requestedLimit
                : 20;

        let cursor = null;
        if (req.query?.cursor !== undefined) {
            const encoded = req.query.cursor;
            if (typeof encoded !== 'string' || encoded.length > 512 ||
                !/^[A-Za-z0-9_-]+$/.test(encoded)) {
                return res.status(400).json({ success: false, error: 'Invalid cursor' });
            }
            try {
                cursor = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
                if (!cursor || typeof cursor.t !== 'string' ||
                    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(cursor.t) ||
                    Number.isNaN(Date.parse(cursor.t)) || !isUuid(cursor.id)) {
                    throw new Error('Invalid cursor fields');
                }
            } catch {
                return res.status(400).json({ success: false, error: 'Invalid cursor' });
            }
        }

        try {
            const values = [req.user.id];
            const conditions = ['reporter_account_id = $1'];

            if (status !== 'all') {
                values.push(status);
                conditions.push(`status = $${values.length}`);
            }

            if (cursor) {
                values.push(cursor.t, cursor.id);
                conditions.push(`(created_at, id) < ($${values.length - 1}::timestamptz, $${values.length}::uuid)`);
            }

            values.push(limit + 1);
            const limitIndex = values.length;

            const result = await pool.query(
                `SELECT id, post_id, comment_id, reel_id, reel_comment_id,
                        reason, details, status, action_taken, created_at, closed_at,
                        to_char(created_at AT TIME ZONE 'UTC',
                            'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at
                   FROM public.reports
                  WHERE ${conditions.join(' AND ')}
                  ORDER BY created_at DESC, id DESC
                  LIMIT $${limitIndex}`,
                values
            );

            const hasMore = result.rows.length > limit;
            const visibleRows = result.rows.slice(0, limit);
            const last = visibleRows[visibleRows.length - 1];
            if (hasMore && (typeof last?.cursor_created_at !== 'string' ||
                !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(last.cursor_created_at))) {
                throw new Error('Report cursor precision unavailable');
            }
            const nextCursor = hasMore && last
                ? Buffer.from(JSON.stringify({
                    t: last.cursor_created_at,
                    id: last.id
                })).toString('base64url')
                : null;

            const reports = visibleRows.map(r => ({
                id: r.id,
                postId: r.post_id,
                commentId: r.comment_id,
                reelId: r.reel_id,
                reelCommentId: r.reel_comment_id,
                reason: r.reason,
                details: r.details,
                status: r.status,
                actionTaken: r.action_taken,
                createdAt: r.created_at,
                closedAt: r.closed_at
            }));

            return res.json({
                success: true,
                reports,
                hasMore,
                nextCursor
            });
        } catch (error) {
            logFailureSafely('api.route', 'List my reports error:', error);
            return res.status(500).json({
                success: false,
                error: 'Could not retrieve reports'
            });
        }
    });

    /*
     * Inspect a specific report submitted by the current user.
     * GET /api/reports/:id
     */
    router.get('/:id', requireAuth, async (req, res) => {
        const { id } = req.params || {};
        if (!isUuid(id)) {
            return res.status(400).json({
                success: false,
                error: 'Invalid reportId'
            });
        }

        try {
            const result = await pool.query(
                `SELECT id, post_id, comment_id, reel_id, reel_comment_id,
                        reason, details, status, action_taken, created_at, closed_at
                   FROM public.reports
                  WHERE id = $1 AND reporter_account_id = $2`,
                [id, req.user.id]
            );

            if (result.rowCount !== 1) {
                return res.status(404).json({
                    success: false,
                    error: 'Report not found'
                });
            }

            const r = result.rows[0];
            return res.json({
                success: true,
                report: {
                    id: r.id,
                    postId: r.post_id,
                    commentId: r.comment_id,
                    reelId: r.reel_id,
                    reelCommentId: r.reel_comment_id,
                    reason: r.reason,
                    details: r.details,
                    status: r.status,
                    actionTaken: r.action_taken,
                    createdAt: r.created_at,
                    closedAt: r.closed_at
                }
            });
        } catch (error) {
            logFailureSafely('api.route', 'Get report error:', error);
            return res.status(500).json({
                success: false,
                error: 'Could not retrieve report'
            });
        }
    });
}

module.exports = router;
