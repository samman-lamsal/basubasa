
const {logError:logFailureSafely}=require('../services/safeErrorLog');
const express = require("express");
const pool = require("../db");
const { reportWriterCoordination } = require("../services/reportWriterCoordination");
const { assertModerationActorInTransaction, sendModerationAuthFailure } = require("../services/moderationActorTransactionGuard");
const acquireCommentV2AccountScopedGate = require("../services/commentV2AccountScopedGate");
const requireAuth = require("../middleware/auth");
const requireModerator = require("../middleware/requireModerator");
const requireAdmin = require("../middleware/requireAdmin");

const router = express.Router();

function isUuid(value) {
    return (
        typeof value === "string" &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
    );
}

// Even with the new identity coordination disabled, never let a malformed
// report choose an arbitrary first target for a moderation action.
function hasExactlyOneReportTarget(report) {
    return ["post_id", "comment_id", "reel_id", "reel_comment_id"]
        .filter(key => report && report[key] != null).length === 1;
}

function encodeCursor(createdAt, id) {
    return Buffer.from(
        JSON.stringify({
            t: createdAt,
            id
        })
    ).toString("base64url");
}

function decodeCursor(cursor) {
    try {
        const decoded = JSON.parse(
            Buffer.from(cursor, "base64url").toString("utf8")
        );

        if (
            typeof decoded.t !== "string" ||
            typeof decoded.id !== "string"
        ) {
            return null;
        }

        return decoded;

    } catch {
        return null;
    }
}


// A connection whose COMMIT acknowledgement or ROLLBACK fails is unsafe to
// return to the pg pool. Track failures on the same client used for all writes.
async function commitModeration(client, state, req, adminOnly) {
    // Locks fence role/session changes; clock expiry still needs a final check.
    await assertModerationActorInTransaction(client, req, adminOnly);
    state.commitAttempted = true;
    try {
        await client.query("COMMIT");
        state.committed = true;
    } catch (error) {
        state.discardError ||= error;
        throw error;
    }
}

async function rollbackModeration(client, state, suppressFailure = false, originalError) {
    if (!client || state.commitAttempted || state.rollbackAttempted) return;
    if (!state.began) {
        state.discardError ||= originalError || new Error('Failed transaction start');
        return;
    }
    state.rollbackAttempted = true;
    try {
        await client.query("ROLLBACK");
    } catch (error) {
        state.discardError ||= error;
        if (!suppressFailure) throw error;
        logFailureSafely('api.route',"Moderation transaction rollback failed:", error);
    }
}

// GET /api/moderation/reports
router.get(
    "/reports",
    requireAuth,
    requireModerator,
    async (req, res) => {
        const allowedStatuses = new Set([
            "pending",
            "reviewing",
            "resolved",
            "dismissed"
        ]);

        const status =
            typeof req.query.status === "string"
                ? req.query.status.trim().toLowerCase()
                : "pending";

        if (
            status !== "all" &&
            !allowedStatuses.has(status)
        ) {
            return res.status(400).json({
                success: false,
                error: "Invalid report status"
            });
        }

        const reason =
            typeof req.query.reason === "string"
                ? req.query.reason.trim().toLowerCase()
                : null;

        if (
            reason !== null &&
            (
                !reason ||
                reason.length > 40
            )
        ) {
            return res.status(400).json({
                success: false,
                error: "Invalid report reason"
            });
        }

        const targetType =
            typeof req.query.targetType === "string"
                ? req.query.targetType.trim().toLowerCase()
                : "all";

        if (
            ![
                "all",
                "post",
                "comment",
                "reel",
                "reel_comment"
            ].includes(targetType)
        ) {
            return res.status(400).json({
                success: false,
                error: "Invalid target type"
            });
        }

        let reviewedByAccountId = null;

        if (
            typeof req.query.reviewedByAccountId === "string" &&
            req.query.reviewedByAccountId.trim()
        ) {
            const rawReviewer =
                req.query.reviewedByAccountId.trim();

            if (rawReviewer === "me") {
                reviewedByAccountId =
                    req.moderator.accountId;

            } else if (isUuid(rawReviewer)) {
                reviewedByAccountId =
                    rawReviewer;

            } else {
                return res.status(400).json({
                    success: false,
                    error: "Invalid reviewedByAccountId"
                });
            }
        }

        const requestedLimit =
            Number(req.query.limit || 20);

        const limit =
            Number.isInteger(requestedLimit) &&
            requestedLimit >= 1 &&
            requestedLimit <= 50
                ? requestedLimit
                : 20;

        let cursor = null;

        if (req.query.cursor) {
            cursor =
                decodeCursor(req.query.cursor);

            if (
                !cursor ||
                Number.isNaN(
                    Date.parse(cursor.t)
                ) ||
                !isUuid(cursor.id)
            ) {
                return res.status(400).json({
                    success: false,
                    error: "Invalid cursor"
                });
            }
        }

        const values = [];
        const conditions = [];

        if (status !== "all") {
            values.push(status);

            conditions.push(
                `r.status = $${values.length}`
            );
        }

        if (reason) {
            values.push(reason);

            conditions.push(
                `r.reason = $${values.length}`
            );
        }

        if (targetType === "post") {
            conditions.push(
                "r.post_id IS NOT NULL"
            );
        }

        if (targetType === "comment") {
            conditions.push(
                "r.comment_id IS NOT NULL"
            );
        }

        if (targetType === "reel") {
            conditions.push(
                "r.reel_id IS NOT NULL"
            );
        }

        if (targetType === "reel_comment") {
            conditions.push(
                "r.reel_comment_id IS NOT NULL"
            );
        }

        if (reviewedByAccountId) {
            values.push(
                reviewedByAccountId
            );

            conditions.push(
                `r.reviewed_by_account_id =
                 $${values.length}::uuid`
            );
        }

        if (cursor) {
            values.push(cursor.t);
            const timeIndex =
                values.length;

            values.push(cursor.id);
            const idIndex =
                values.length;

            conditions.push(
                `(r.created_at, r.id) <
                 (
                    $${timeIndex}::timestamptz,
                    $${idIndex}::uuid
                 )`
            );
        }

        values.push(limit + 1);
        const limitIndex =
            values.length;

        const where =
            conditions.length
                ? `WHERE ${
                    conditions.join(" AND ")
                }`
                : "";

        try {
            const result =
                await pool.query(
                    `SELECT
                        r.id,
                        r.reporter_account_id,
                        reporter_acc.account_type AS reporter_account_type,

                        r.post_id,
                        r.comment_id,
                        r.reel_id,
                        r.reel_comment_id,

                        r.reason,
                        r.details,
                        r.status,
                        r.created_at,

                        r.reviewed_by_account_id,
                        r.reviewed_at,
                        r.resolution_note,
                        r.action_taken,
                        r.closed_at,

                        to_char(
                            r.created_at
                                AT TIME ZONE 'UTC',
                            'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
                        ) AS cursor_created_at,

                        reviewer.role
                            AS reviewer_role,

                        reviewer_np.username
                            AS reviewer_username,


                        /* Post target */
                        p.content
                            AS post_content,

                        p.media_url
                            AS post_media_url,

                        p.account_id
                            AS post_author_account_id,

                        p.deleted_at
                            AS post_deleted_at,

                        pa.public_alias
                            AS post_anonymous_alias,

                        pnp.username
                            AS post_author_username,

                        post_author.status
                            AS post_author_status,

                        post_author.role
                            AS post_author_role,


                        /* Normal comment target */
                        c.content
                            AS comment_content,

                        c.account_id
                            AS comment_author_account_id,

                        c.deleted_at
                            AS comment_deleted_at,

                        ca.public_alias
                            AS comment_anonymous_alias,

                        cnp.username
                            AS comment_author_username,

                        comment_author.status
                            AS comment_author_status,

                        comment_author.role
                            AS comment_author_role,


                        /* Reel target */
                        reel.caption
                            AS reel_caption,

                        reel.account_id
                            AS reel_author_account_id,

                        reel.video_media_id
                            AS reel_video_media_id,

                        reel.thumbnail_media_id
                            AS reel_thumbnail_media_id,

                        reel.duration_ms
                            AS reel_duration_ms,

                        reel.width
                            AS reel_width,

                        reel.height
                            AS reel_height,

                        reel.deleted_at
                            AS reel_deleted_at,

                        reel_alias.public_alias
                            AS reel_anonymous_alias,

                        reel_np.username
                            AS reel_author_username,

                        reel_author.status
                            AS reel_author_status,

                        reel_author.role
                            AS reel_author_role,


                        /* Reel comment target */
                        rc.reel_id
                            AS reel_comment_reel_id,

                        rc.parent_comment_id
                            AS reel_comment_parent_comment_id,

                        rc.content
                            AS reel_comment_content,

                        rc.account_id
                            AS reel_comment_author_account_id,

                        rc.deleted_at
                            AS reel_comment_deleted_at,

                        rc_alias.public_alias
                            AS reel_comment_anonymous_alias,

                        rc_np.username
                            AS reel_comment_author_username,

                        rc_author.status
                            AS reel_comment_author_status,

                        rc_author.role
                            AS reel_comment_author_role


                     FROM reports r


                     /* Reviewer */
                     LEFT JOIN accounts reviewer
                       ON reviewer.id =
                          r.reviewed_by_account_id

                     LEFT JOIN normal_profiles reviewer_np
                       ON reviewer_np.account_id =
                          r.reviewed_by_account_id


                     /* Post */
                     LEFT JOIN posts p
                       ON p.id = r.post_id

                     LEFT JOIN accounts post_author
                       ON post_author.id =
                          p.account_id

                     LEFT JOIN anonymous_aliases pa
                       ON pa.id =
                          p.anonymous_alias_id

                     LEFT JOIN normal_profiles pnp
                       ON pnp.account_id =
                          p.account_id


                     /* Comment */
                     LEFT JOIN comments c
                       ON c.id =
                          r.comment_id

                     LEFT JOIN accounts comment_author
                       ON comment_author.id =
                          c.account_id

                     LEFT JOIN anonymous_aliases ca
                       ON ca.id =
                          c.anonymous_alias_id

                     LEFT JOIN normal_profiles cnp
                       ON cnp.account_id =
                          c.account_id


                     /* Reel */
                     LEFT JOIN reels reel
                       ON reel.id =
                          r.reel_id

                     LEFT JOIN accounts reel_author
                       ON reel_author.id =
                          reel.account_id

                     LEFT JOIN anonymous_aliases reel_alias
                       ON reel_alias.id =
                          reel.anonymous_alias_id

                     LEFT JOIN normal_profiles reel_np
                       ON reel_np.account_id =
                          reel.account_id


                     /* Reel comment */
                     LEFT JOIN reel_comments rc
                       ON rc.id =
                          r.reel_comment_id

                     LEFT JOIN accounts rc_author
                       ON rc_author.id =
                          rc.account_id

                     LEFT JOIN anonymous_aliases rc_alias
                       ON rc_alias.id =
                          rc.anonymous_alias_id

                     LEFT JOIN normal_profiles rc_np
                       ON rc_np.account_id =
                          rc.account_id

                     LEFT JOIN accounts reporter_acc
                       ON reporter_acc.id =
                          r.reporter_account_id


                     ${where}

                     ORDER BY
                        r.created_at DESC,
                        r.id DESC

                     LIMIT $${limitIndex}`,
                    values
                );


            const hasMore =
                result.rows.length >
                limit;

            const rows =
                result.rows.slice(
                    0,
                    limit
                );


            function normalOrAnonymous(
                anonymousAlias,
                username
            ) {
                return anonymousAlias
                    ? {
                        type:
                            "anonymous",
                        alias:
                            anonymousAlias
                    }
                    : {
                        type:
                            "normal",
                        username:
                            username
                    };
            }


            const reports =
                rows.map((row) => {
                    let target;

                    if (row.post_id) {
                        target = {
                            type: "post",

                            id:
                                row.post_id,

                            content:
                                row.post_content,

                            mediaUrl:
                                row.post_media_url,

                            deleted:
                                row.post_deleted_at !==
                                null,

                            authorAccountId:
                                row.post_author_account_id,

                            authorAccountStatus:
                                row.post_author_status,

                            authorAccountRole:
                                row.post_author_role,

                            author:
                                normalOrAnonymous(
                                    row.post_anonymous_alias,
                                    row.post_author_username
                                )
                        };

                    } else if (
                        row.comment_id
                    ) {
                        target = {
                            type: "comment",

                            id:
                                row.comment_id,

                            content:
                                row.comment_content,

                            deleted:
                                row.comment_deleted_at !==
                                null,

                            authorAccountId:
                                row.comment_author_account_id,

                            authorAccountStatus:
                                row.comment_author_status,

                            authorAccountRole:
                                row.comment_author_role,

                            author:
                                normalOrAnonymous(
                                    row.comment_anonymous_alias,
                                    row.comment_author_username
                                )
                        };

                    } else if (
                        row.reel_id
                    ) {
                        target = {
                            type: "reel",

                            id:
                                row.reel_id,

                            caption:
                                row.reel_caption,

                            videoMediaId:
                                row.reel_video_media_id,

                            thumbnailMediaId:
                                row.reel_thumbnail_media_id,

                            durationMs:
                                row.reel_duration_ms,

                            width:
                                row.reel_width,

                            height:
                                row.reel_height,

                            deleted:
                                row.reel_deleted_at !==
                                null,

                            authorAccountId:
                                row.reel_author_account_id,

                            authorAccountStatus:
                                row.reel_author_status,

                            authorAccountRole:
                                row.reel_author_role,

                            author:
                                normalOrAnonymous(
                                    row.reel_anonymous_alias,
                                    row.reel_author_username
                                )
                        };

                    } else {
                        target = {
                            type:
                                "reel_comment",

                            id:
                                row.reel_comment_id,

                            reelId:
                                row.reel_comment_reel_id,

                            parentCommentId:
                                row.reel_comment_parent_comment_id,

                            content:
                                row.reel_comment_content,

                            deleted:
                                row.reel_comment_deleted_at !==
                                null,

                            authorAccountId:
                                row.reel_comment_author_account_id,

                            authorAccountStatus:
                                row.reel_comment_author_status,

                            authorAccountRole:
                                row.reel_comment_author_role,

                            author:
                                normalOrAnonymous(
                                    row.reel_comment_anonymous_alias,
                                    row.reel_comment_author_username
                                )
                        };
                    }


                    return {
                        id:
                            row.id,

                        // Only a positively verified normal account may expose its id.
                        // Missing/deleted/unexpected account types fail closed.
                        reporterAccountId:
                            row.reporter_account_type === 'normal'
                                ? row.reporter_account_id
                                : null,

                        reason:
                            row.reason,

                        details:
                            row.details,

                        status:
                            row.status,

                        createdAt:
                            row.created_at,

                        reviewer:
                            row.reviewed_by_account_id
                                ? {
                                    accountId:
                                        row.reviewed_by_account_id,

                                    username:
                                        row.reviewer_username,

                                    role:
                                        row.reviewer_role
                                }
                                : null,

                        reviewedAt:
                            row.reviewed_at,

                        resolutionNote:
                            row.resolution_note,

                        actionTaken:
                            row.action_taken,

                        closedAt:
                            row.closed_at,

                        target
                    };
                });


            const last =
                rows[
                    rows.length - 1
                ];

            return res.json({
                success: true,

                filters: {
                    status,
                    reason,
                    targetType,
                    reviewedByAccountId
                },

                reports,

                pagination: {
                    hasMore,

                    nextCursor:
                        hasMore && last
                            ? encodeCursor(
                                last.cursor_created_at,
                                last.id
                            )
                            : null
                }
            });

        } catch (error) {
            logFailureSafely('api.route',
                "Load moderation reports error:",
                error
            );

            return res.status(500).json({
                success: false,
                error:
                    "Could not load moderation reports"
            });
        }
    }
);


// Claim a pending report for moderation
// POST /api/moderation/reports/:reportId/claim
router.post(
    "/reports/:reportId/claim",
    requireAuth,
    requireModerator,
    async (req, res) => {
        const { reportId } = req.params;

        if (!isUuid(reportId)) {
            return res.status(400).json({
                success: false,
                error: "Invalid report ID"
            });
        }

        let client;

        const transactionState = { discardError: null, began: false, commitAttempted: false, committed: false, rollbackAttempted: false };

        try {
            client = await pool.connect();
            await client.query("BEGIN");
            transactionState.began = true;
            await reportWriterCoordination(client, {reportId, user:req.user, role:req.moderator, adminOnly:false, removeContent:false});
            await assertModerationActorInTransaction(client, req, false);

            const result = await client.query(
                `UPDATE reports
                 SET status = 'reviewing',
                     reviewed_by_account_id = $2,
                     reviewed_at = NOW(),
                     resolution_note = NULL,
                     action_taken = NULL,
                     closed_at = NULL
                 WHERE id = $1
                   AND status = 'pending'
                   AND (
                      (post_id IS NOT NULL)::int +
                      (comment_id IS NOT NULL)::int +
                      (reel_id IS NOT NULL)::int +
                      (reel_comment_id IS NOT NULL)::int
                   ) = 1
                 RETURNING
                    id,
                    post_id,
                    comment_id,
                    reel_id,
                    reel_comment_id,
                    reason,
                    details,
                    status,
                    reviewed_by_account_id,
                    reviewed_at,
                    created_at`,
                [
                    reportId,
                    req.moderator.accountId
                ]
            );

            if (result.rowCount === 0) {
                const existing = await client.query(
                    `SELECT status,post_id,comment_id,reel_id,reel_comment_id
                     FROM reports
                     WHERE id = $1`,
                    [reportId]
                );

                await rollbackModeration(client, transactionState);

                if (existing.rowCount === 0) {
                    return res.status(404).json({
                        success: false,
                        error: "Report not found"
                    });
                }

                if (existing.rows[0].status === "pending" &&
                    !hasExactlyOneReportTarget(existing.rows[0])) {
                    return res.status(409).json({
                        success: false,
                        error: "Report has an invalid content target"
                    });
                }

                return res.status(409).json({
                    success: false,
                    error: "Report is no longer pending",
                    status: existing.rows[0].status
                });
            }

            const report = result.rows[0];

            await client.query(
                `INSERT INTO moderation_actions
                    (
                        moderator_account_id,
                        report_id,
                        target_account_id,
                        post_id,
                        comment_id,
                        reel_id,
                        reel_comment_id,
                        action
                    )
                 VALUES (
                    $1,
                    $2,
                    COALESCE(
                        (SELECT account_id FROM posts WHERE id = $3),
                        (SELECT account_id FROM comments WHERE id = $4),
                        (SELECT account_id FROM reels WHERE id = $5),
                        (SELECT account_id FROM reel_comments WHERE id = $6)
                    ),
                    $3,
                    $4,
                    $5,
                    $6,
                    'report_claimed'
                 )`,
                [
                    req.moderator.accountId,
                    report.id,
                    report.post_id,
                    report.comment_id,
                    report.reel_id,
                    report.reel_comment_id
                ]
            );

            await commitModeration(client, transactionState, req, false);

            return res.json({
                success: true,
                report: {
                    id: report.id,
                    postId: report.post_id,
                    commentId: report.comment_id,
                    reelId: report.reel_id,
                    reelCommentId: report.reel_comment_id,
                    reason: report.reason,
                    details: report.details,
                    status: report.status,
                    reviewedByAccountId:
                        report.reviewed_by_account_id,
                    reviewedAt: report.reviewed_at,
                    createdAt: report.created_at
                }
            });

        } catch (error) {
            await rollbackModeration(client, transactionState, true, error);
            if (sendModerationAuthFailure(res, error, transactionState)) return;

            logFailureSafely('api.route',"Claim report error:", error);

            return res.status(500).json({
                success: false,
                error: "Could not claim report"
            });

        } finally {
            if (client) client.release(transactionState.discardError || undefined);
        }
    }
);


// Dismiss an invalid/unfounded report
// POST /api/moderation/reports/:reportId/dismiss
router.post(
    "/reports/:reportId/dismiss",
    requireAuth,
    requireModerator,
    async (req, res) => {
        const { reportId } = req.params;
        const { note } = req.body;

        if (!isUuid(reportId)) {
            return res.status(400).json({
                success: false,
                error: "Invalid report ID"
            });
        }

        if (
            typeof note !== "string" ||
            !note.trim() ||
            note.trim().length > 2000
        ) {
            return res.status(400).json({
                success: false,
                error: "Resolution note is required and cannot exceed 2000 characters"
            });
        }

        let client;

        const transactionState = { discardError: null, began: false, commitAttempted: false, committed: false, rollbackAttempted: false };

        try {
            client = await pool.connect();
            await client.query("BEGIN");
            transactionState.began = true;
            await reportWriterCoordination(client, {reportId, user:req.user, role:req.moderator, adminOnly:false, removeContent:false});
            await assertModerationActorInTransaction(client, req, false);

            const locked = await client.query(
                `SELECT
                    id,
                    post_id,
                    comment_id,
                    reel_id,
                    reel_comment_id,
                    status,
                    reviewed_by_account_id
                 FROM reports
                 WHERE id = $1
                 FOR UPDATE`,
                [reportId]
            );

            if (locked.rowCount === 0) {
                await rollbackModeration(client, transactionState);

                return res.status(404).json({
                    success: false,
                    error: "Report not found"
                });
            }

            const report = locked.rows[0];

            if (!hasExactlyOneReportTarget(report)) {
                await rollbackModeration(client, transactionState);
                return res.status(409).json({
                    success: false,
                    error: "Report has an invalid content target"
                });
            }


            if (report.status !== "reviewing") {
                await rollbackModeration(client, transactionState);

                return res.status(409).json({
                    success: false,
                    error: "Report is not currently being reviewed",
                    status: report.status
                });
            }

            if (
                report.reviewed_by_account_id !==
                req.moderator.accountId
            ) {
                await rollbackModeration(client, transactionState);

                return res.status(403).json({
                    success: false,
                    error: "This report is assigned to another moderator"
                });
            }

            const result = await client.query(
                `UPDATE reports
                 SET status = 'dismissed',
                     resolution_note = $2,
                     action_taken = 'none',
                     closed_at = NOW()
                 WHERE id = $1
                 RETURNING
                    id,
                    status,
                    resolution_note,
                    action_taken,
                    reviewed_by_account_id,
                    reviewed_at,
                    closed_at`,
                [reportId, note.trim()]
            );

            await client.query(
                `INSERT INTO moderation_actions
                    (
                        moderator_account_id,
                        report_id,
                        target_account_id,
                        post_id,
                        comment_id,
                        reel_id,
                        reel_comment_id,
                        action,
                        note
                    )
                 VALUES (
                    $1,
                    $2,
                    COALESCE(
                        (SELECT account_id FROM posts WHERE id = $3),
                        (SELECT account_id FROM comments WHERE id = $4),
                        (SELECT account_id FROM reels WHERE id = $5),
                        (SELECT account_id FROM reel_comments WHERE id = $6)
                    ),
                    $3,
                    $4,
                    $5,
                    $6,
                    'report_dismissed',
                    $7
                 )`,
                [
                    req.moderator.accountId,
                    report.id,
                    report.post_id,
                    report.comment_id,
                    report.reel_id,
                    report.reel_comment_id,
                    note.trim()
                ]
            );

            // DSA Art 17: record the moderation decision for user transparency
            {
                const tgtType = report.post_id ? 'post' : report.comment_id ? 'comment'
                    : report.reel_id ? 'reel' : 'reel_comment';
                const tgtId = report.post_id || report.comment_id || report.reel_id || report.reel_comment_id;
                await client.query(
                    `INSERT INTO public.basubasa_moderation_transparency
                     (report_id, decision_type, legal_basis, explanation,
                      affected_content_type, affected_content_id,
                      affected_account_id, decided_by_account_id, appeal_available)
                     VALUES ($1, 'report_dismissed', 'terms_of_service', $2,
                      $3, $4,
                      COALESCE(
                        (SELECT account_id FROM posts WHERE id = $5),
                        (SELECT account_id FROM comments WHERE id = $6),
                        (SELECT account_id FROM reels WHERE id = $7),
                        (SELECT account_id FROM reel_comments WHERE id = $8)
                      ),
                      $9, false)`,
                     [report.id, `Report dismissed after review: ${note.trim()}`, tgtType, tgtId,
                      report.post_id, report.comment_id, report.reel_id, report.reel_comment_id,
                      req.moderator.accountId]
                 );
            }

            await commitModeration(client, transactionState, req, false);

            const updated = result.rows[0];

            return res.json({
                success: true,
                report: {
                    id: updated.id,
                    status: updated.status,
                    resolutionNote: updated.resolution_note,
                    actionTaken: updated.action_taken,
                    reviewedByAccountId:
                        updated.reviewed_by_account_id,
                    reviewedAt: updated.reviewed_at,
                    closedAt: updated.closed_at
                }
            });

        } catch (error) {
            await rollbackModeration(client, transactionState, true, error);
            if (sendModerationAuthFailure(res, error, transactionState)) return;

            logFailureSafely('api.route',"Dismiss report error:", error);

            return res.status(500).json({
                success: false,
                error: "Could not dismiss report"
            });

        } finally {
            if (client) client.release(transactionState.discardError || undefined);
        }
    }
);


// Resolve a reviewed report without a punitive action
// POST /api/moderation/reports/:reportId/resolve
router.post(
    "/reports/:reportId/resolve",
    requireAuth,
    requireModerator,
    async (req, res) => {
        const { reportId } = req.params;
        const { note } = req.body;

        if (!isUuid(reportId)) {
            return res.status(400).json({
                success: false,
                error: "Invalid report ID"
            });
        }

        if (
            typeof note !== "string" ||
            !note.trim() ||
            note.trim().length > 2000
        ) {
            return res.status(400).json({
                success: false,
                error: "Resolution note is required and cannot exceed 2000 characters"
            });
        }

        let client;

        const transactionState = { discardError: null, began: false, commitAttempted: false, committed: false, rollbackAttempted: false };

        try {
            client = await pool.connect();
            await client.query("BEGIN");
            transactionState.began = true;
            await reportWriterCoordination(client, {reportId, user:req.user, role:req.moderator, adminOnly:false, removeContent:false});
            await assertModerationActorInTransaction(client, req, false);

            const locked = await client.query(
                `SELECT
                    id,
                    post_id,
                    comment_id,
                    reel_id,
                    reel_comment_id,
                    status,
                    reviewed_by_account_id
                 FROM reports
                 WHERE id = $1
                 FOR UPDATE`,
                [reportId]
            );

            if (locked.rowCount === 0) {
                await rollbackModeration(client, transactionState);

                return res.status(404).json({
                    success: false,
                    error: "Report not found"
                });
            }

            const report = locked.rows[0];

            if (!hasExactlyOneReportTarget(report)) {
                await rollbackModeration(client, transactionState);
                return res.status(409).json({
                    success: false,
                    error: "Report has an invalid content target"
                });
            }


            if (report.status !== "reviewing") {
                await rollbackModeration(client, transactionState);

                return res.status(409).json({
                    success: false,
                    error: "Report is not currently being reviewed",
                    status: report.status
                });
            }

            if (
                report.reviewed_by_account_id !==
                req.moderator.accountId
            ) {
                await rollbackModeration(client, transactionState);

                return res.status(403).json({
                    success: false,
                    error: "This report is assigned to another moderator"
                });
            }

            const result = await client.query(
                `UPDATE reports
                 SET status = 'resolved',
                     resolution_note = $2,
                     action_taken = 'none',
                     closed_at = NOW()
                 WHERE id = $1
                 RETURNING
                    id,
                    status,
                    resolution_note,
                    action_taken,
                    reviewed_by_account_id,
                    reviewed_at,
                    closed_at`,
                [reportId, note.trim()]
            );

            await client.query(
                `INSERT INTO moderation_actions
                    (
                        moderator_account_id,
                        report_id,
                        target_account_id,
                        post_id,
                        comment_id,
                        reel_id,
                        reel_comment_id,
                        action,
                        note
                    )
                 VALUES (
                    $1,
                    $2,
                    COALESCE(
                        (SELECT account_id FROM posts WHERE id = $3),
                        (SELECT account_id FROM comments WHERE id = $4),
                        (SELECT account_id FROM reels WHERE id = $5),
                        (SELECT account_id FROM reel_comments WHERE id = $6)
                    ),
                    $3,
                    $4,
                    $5,
                    $6,
                    'report_resolved',
                    $7
                 )`,
                [
                    req.moderator.accountId,
                    report.id,
                    report.post_id,
                    report.comment_id,
                    report.reel_id,
                    report.reel_comment_id,
                    note.trim()
                ]
            );

            // DSA Art 17: record the moderation decision for user transparency
            {
                const tgtType = report.post_id ? 'post' : report.comment_id ? 'comment'
                    : report.reel_id ? 'reel' : 'reel_comment';
                const tgtId = report.post_id || report.comment_id || report.reel_id || report.reel_comment_id;
                await client.query(
                    `INSERT INTO public.basubasa_moderation_transparency
                     (report_id, decision_type, legal_basis, explanation,
                      affected_content_type, affected_content_id,
                      affected_account_id, decided_by_account_id, appeal_available)
                     VALUES ($1, 'report_upheld', 'terms_of_service', $2,
                      $3, $4,
                      COALESCE(
                        (SELECT account_id FROM posts WHERE id = $5),
                        (SELECT account_id FROM comments WHERE id = $6),
                        (SELECT account_id FROM reels WHERE id = $7),
                        (SELECT account_id FROM reel_comments WHERE id = $8)
                      ),
                      $9, false)`,
                     [report.id, `Report upheld after review: ${note.trim()}`, tgtType, tgtId,
                      report.post_id, report.comment_id, report.reel_id, report.reel_comment_id,
                      req.moderator.accountId]
                );
            }

            await commitModeration(client, transactionState, req, false);

            const updated = result.rows[0];

            return res.json({
                success: true,
                report: {
                    id: updated.id,
                    status: updated.status,
                    resolutionNote: updated.resolution_note,
                    actionTaken: updated.action_taken,
                    reviewedByAccountId:
                        updated.reviewed_by_account_id,
                    reviewedAt: updated.reviewed_at,
                    closedAt: updated.closed_at
                }
            });

        } catch (error) {
            await rollbackModeration(client, transactionState, true, error);
            if (sendModerationAuthFailure(res, error, transactionState)) return;

            logFailureSafely('api.route',"Resolve report error:", error);

            return res.status(500).json({
                success: false,
                error: "Could not resolve report"
            });

        } finally {
            if (client) client.release(transactionState.discardError || undefined);
        }
    }
);


// Remove reported content and resolve the report
// POST /api/moderation/reports/:reportId/remove-content
router.post(
    "/reports/:reportId/remove-content",
    requireAuth,
    requireModerator,
    async (req, res) => {
        const { reportId } = req.params;
        const { note } = req.body;

        if (!isUuid(reportId)) {
            return res.status(400).json({
                success: false,
                error: "Invalid report ID"
            });
        }

        if (
            typeof note !== "string" ||
            !note.trim() ||
            note.trim().length > 2000
        ) {
            return res.status(400).json({
                success: false,
                error:
                    "Moderation note is required and cannot exceed 2000 characters"
            });
        }

        let client;

        const transactionState = { discardError: null, began: false, commitAttempted: false, committed: false, rollbackAttempted: false };

        try {
            client = await pool.connect();
            await client.query("BEGIN");
            transactionState.began = true;
            await reportWriterCoordination(client, {reportId, user:req.user, role:req.moderator, adminOnly:false, removeContent:true});
            await assertModerationActorInTransaction(client, req, false);

            const reportResult =
                await client.query(
                    `SELECT
                        id,
                        post_id,
                        comment_id,
                        reel_id,
                        reel_comment_id,
                        status,
                        reviewed_by_account_id
                     FROM reports
                     WHERE id = $1
                     FOR UPDATE`,
                    [reportId]
                );

            if (reportResult.rowCount === 0) {
                await rollbackModeration(client, transactionState);

                return res.status(404).json({
                    success: false,
                    error: "Report not found"
                });
            }

            const report =
                reportResult.rows[0];

            // With the identity coordination gates closed, a malformed legacy
            // report must still never cause a soft-delete of an arbitrary first
            // target. Require exactly one content reference before any mutation.
            if (!hasExactlyOneReportTarget(report)) {
                await rollbackModeration(client, transactionState);
                return res.status(409).json({
                    success: false,
                    error: "Report has an invalid content target"
                });
            }

            if (report.status !== "reviewing") {
                await rollbackModeration(client, transactionState);

                return res.status(409).json({
                    success: false,
                    error:
                        "Report is not currently being reviewed",
                    status: report.status
                });
            }

            if (
                report.reviewed_by_account_id !==
                req.moderator.accountId
            ) {
                await rollbackModeration(client, transactionState);

                return res.status(403).json({
                    success: false,
                    error:
                        "This report is assigned to another moderator"
                });
            }


            let targetAccountId;
            let targetType;
            let targetId;


            /*
             * POST
             */
            if (report.post_id) {
                const target =
                    await client.query(
                        `SELECT
                            id,
                            account_id,
                            deleted_at
                         FROM posts
                         WHERE id = $1
                         FOR UPDATE`,
                        [report.post_id]
                    );

                if (target.rowCount === 0) {
                    await rollbackModeration(client, transactionState);

                    return res.status(404).json({
                        success: false,
                        error:
                            "Reported post no longer exists"
                    });
                }

                if (
                    target.rows[0].deleted_at !== null
                ) {
                    await rollbackModeration(client, transactionState);

                    return res.status(409).json({
                        success: false,
                        error:
                            "Reported post is already removed"
                    });
                }

                targetAccountId =
                    target.rows[0].account_id;

                targetType = "post";
                targetId = report.post_id;

                const removal = await client.query(
                    `UPDATE posts
                     SET deleted_at = NOW()
                     WHERE id = $1
                       AND deleted_at IS NULL`,
                    [report.post_id]
                );

                // Do not delete notifications or resolve the report if the
                // soft-delete update no longer affected exactly one row.
                if (removal.rowCount !== 1) {
                    throw new Error("Moderation target update was not applied");
                }

                await client.query(
                    `DELETE FROM notifications
                     WHERE post_id = $1`,
                    [report.post_id]
                );
            }


            /*
             * NORMAL COMMENT
             */
            else if (report.comment_id) {
                const target =
                    await client.query(
                        `SELECT
                            id,
                            account_id,
                            deleted_at
                         FROM comments
                         WHERE id = $1
                         FOR UPDATE`,
                        [report.comment_id]
                    );

                if (target.rowCount === 0) {
                    await rollbackModeration(client, transactionState);

                    return res.status(404).json({
                        success: false,
                        error:
                            "Reported comment no longer exists"
                    });
                }

                if (
                    target.rows[0].deleted_at !== null
                ) {
                    await rollbackModeration(client, transactionState);

                    return res.status(409).json({
                        success: false,
                        error:
                            "Reported comment is already removed"
                    });
                }

                targetAccountId =
                    target.rows[0].account_id;

                targetType = "comment";
                targetId = report.comment_id;

                const removal = await client.query(
                    `UPDATE comments
                     SET deleted_at = NOW()
                     WHERE id = $1
                       AND deleted_at IS NULL`,
                    [report.comment_id]
                );

                // Do not delete notifications or resolve the report if the
                // soft-delete update no longer affected exactly one row.
                if (removal.rowCount !== 1) {
                    throw new Error("Moderation target update was not applied");
                }

                await client.query(
                    `DELETE FROM notifications
                     WHERE comment_id = $1`,
                    [report.comment_id]
                );
            }


            /*
             * REEL
             *
             * Soft-delete the Reel. We intentionally
             * keep its media files/media_assets for
             * moderation history and audit purposes.
             */
            else if (report.reel_id) {
                const target =
                    await client.query(
                        `SELECT
                            id,
                            account_id,
                            deleted_at
                         FROM reels
                         WHERE id = $1
                         FOR UPDATE`,
                        [report.reel_id]
                    );

                if (target.rowCount === 0) {
                    await rollbackModeration(client, transactionState);

                    return res.status(404).json({
                        success: false,
                        error:
                            "Reported Reel no longer exists"
                    });
                }

                if (
                    target.rows[0].deleted_at !== null
                ) {
                    await rollbackModeration(client, transactionState);

                    return res.status(409).json({
                        success: false,
                        error:
                            "Reported Reel is already removed"
                    });
                }

                targetAccountId =
                    target.rows[0].account_id;

                targetType = "reel";
                targetId = report.reel_id;

                const removal = await client.query(
                    `UPDATE reels
                     SET deleted_at = NOW()
                     WHERE id = $1
                       AND deleted_at IS NULL`,
                    [report.reel_id]
                );

                // Do not delete notifications or resolve the report if the
                // soft-delete update no longer affected exactly one row.
                if (removal.rowCount !== 1) {
                    throw new Error("Moderation target update was not applied");
                }

                /*
                 * Prevent likes/comments/replies etc.
                 * from linking users to a removed Reel.
                 */
                await client.query(
                    `DELETE FROM notifications
                     WHERE reel_id = $1`,
                    [report.reel_id]
                );
            }


            /*
             * REEL COMMENT
             */
            else if (report.reel_comment_id) {
                const target =
                    await client.query(
                        `SELECT
                            id,
                            account_id,
                            deleted_at
                         FROM reel_comments
                         WHERE id = $1
                         FOR UPDATE`,
                        [report.reel_comment_id]
                    );

                if (target.rowCount === 0) {
                    await rollbackModeration(client, transactionState);

                    return res.status(404).json({
                        success: false,
                        error:
                            "Reported Reel comment no longer exists"
                    });
                }

                if (
                    target.rows[0].deleted_at !== null
                ) {
                    await rollbackModeration(client, transactionState);

                    return res.status(409).json({
                        success: false,
                        error:
                            "Reported Reel comment is already removed"
                    });
                }

                targetAccountId =
                    target.rows[0].account_id;

                targetType =
                    "reel_comment";

                targetId =
                    report.reel_comment_id;

                const removal = await client.query(
                    `UPDATE reel_comments
                     SET deleted_at = NOW()
                     WHERE id = $1
                       AND deleted_at IS NULL`,
                    [report.reel_comment_id]
                );

                // Do not delete notifications or resolve the report if the
                // soft-delete update no longer affected exactly one row.
                if (removal.rowCount !== 1) {
                    throw new Error("Moderation target update was not applied");
                }

                await client.query(
                    `DELETE FROM notifications
                     WHERE reel_comment_id = $1`,
                    [report.reel_comment_id]
                );
            }


            /*
             * Defensive fallback for corrupted or
             * legacy reports without a target.
             */
            else {
                await rollbackModeration(client, transactionState);

                return res.status(409).json({
                    success: false,
                    error:
                        "Report has no valid content target"
                });
            }


            const resolved =
                await client.query(
                    `UPDATE reports
                     SET status = 'resolved',
                         resolution_note = $2,
                         action_taken =
                            'content_removed',
                         closed_at = NOW()
                     WHERE id = $1
                     RETURNING
                        id,
                        status,
                        resolution_note,
                        action_taken,
                        reviewed_by_account_id,
                        reviewed_at,
                        closed_at`,
                    [
                        reportId,
                        note.trim()
                    ]
                );


            if (resolved.rowCount !== 1 || !resolved.rows[0]) {
                throw new Error("Moderation report resolution was not applied");
            }

            const actionAudit = await client.query(
                `INSERT INTO moderation_actions
                    (
                        moderator_account_id,
                        report_id,
                        target_account_id,
                        post_id,
                        comment_id,
                        reel_id,
                        reel_comment_id,
                        action,
                        note
                    )
                 VALUES (
                    $1,
                    $2,
                    $3,
                    $4,
                    $5,
                    $6,
                    $7,
                    'content_removed',
                    $8
                 )`,
                [
                    req.moderator.accountId,
                    reportId,
                    targetAccountId,
                    report.post_id,
                    report.comment_id,
                    report.reel_id,
                    report.reel_comment_id,
                    note.trim()
                ]
            );


            if (actionAudit.rowCount !== 1) {
                throw new Error("Moderation audit insertion was not applied");
            }

            // DSA Art 17: record the content removal for user transparency.
            // The affected user must be able to see why their content was removed
            // and that an appeal is available.
            await client.query(
                `INSERT INTO public.basubasa_moderation_transparency
                 (report_id, decision_type, legal_basis, explanation,
                  affected_content_type, affected_content_id,
                  affected_account_id, decided_by_account_id, appeal_available)
                 VALUES ($1, 'content_removed', 'terms_of_service', $2,
                  $3, $4, $5, $6, true)`,
                 [reportId, `Content removed after review: ${note.trim()}`, targetType, targetId,
                  targetAccountId, req.moderator.accountId]
             );

            await commitModeration(client, transactionState, req, false);

            const updated =
                resolved.rows[0];

            return res.json({
                success: true,
                removed: true,

                target: {
                    type: targetType,
                    id: targetId
                },

                report: {
                    id:
                        updated.id,

                    status:
                        updated.status,

                    resolutionNote:
                        updated.resolution_note,

                    actionTaken:
                        updated.action_taken,

                    reviewedByAccountId:
                        updated.reviewed_by_account_id,

                    reviewedAt:
                        updated.reviewed_at,

                    closedAt:
                        updated.closed_at
                }
            });

        } catch (error) {
            await rollbackModeration(client, transactionState, true, error);
            if (sendModerationAuthFailure(res, error, transactionState)) return;

            logFailureSafely('api.route',
                "Moderation content removal error:",
                error
            );

            return res.status(500).json({
                success: false,
                error:
                    "Could not remove reported content"
            });

        } finally {
            if (client) client.release(transactionState.discardError || undefined);
        }
    }
);


// Temporarily suspend the author of reported content
// POST /api/moderation/reports/:reportId/suspend-account
router.post(
    "/reports/:reportId/suspend-account",
    requireAuth,
    requireModerator,
    async (req, res) => {
        const { reportId } = req.params;
        const { durationHours, note } = req.body;

        if (!isUuid(reportId)) {
            return res.status(400).json({
                success: false,
                error: "Invalid report ID"
            });
        }

        if (
            !Number.isInteger(durationHours) ||
            durationHours < 1 ||
            durationHours > 720
        ) {
            return res.status(400).json({
                success: false,
                error: "durationHours must be an integer between 1 and 720"
            });
        }

        if (
            typeof note !== "string" ||
            !note.trim() ||
            note.trim().length > 2000
        ) {
            return res.status(400).json({
                success: false,
                error: "Moderation note is required and cannot exceed 2000 characters"
            });
        }

        let client;

        const transactionState = { discardError: null, began: false, commitAttempted: false, committed: false, rollbackAttempted: false };

        try {
            client = await pool.connect();
            await client.query("BEGIN");
            transactionState.began = true;
            await reportWriterCoordination(client, {reportId, user:req.user, role:req.moderator, adminOnly:false, removeContent:false});
            await assertModerationActorInTransaction(client, req, false);

            const reportResult = await client.query(
                `SELECT
                    id,
                    post_id,
                    comment_id,
                    reel_id,
                    reel_comment_id,
                    status,
                    reviewed_by_account_id
                 FROM reports
                 WHERE id = $1
                 FOR UPDATE`,
                [reportId]
            );

            if (reportResult.rowCount === 0) {
                await rollbackModeration(client, transactionState);

                return res.status(404).json({
                    success: false,
                    error: "Report not found"
                });
            }

            const report = reportResult.rows[0];

            if (!hasExactlyOneReportTarget(report)) {
                await rollbackModeration(client, transactionState);
                return res.status(409).json({
                    success: false,
                    error: "Report has an invalid content target"
                });
            }


            if (report.status !== "reviewing") {
                await rollbackModeration(client, transactionState);

                return res.status(409).json({
                    success: false,
                    error: "Report is not currently being reviewed",
                    status: report.status
                });
            }

            if (
                report.reviewed_by_account_id !==
                req.moderator.accountId
            ) {
                await rollbackModeration(client, transactionState);

                return res.status(403).json({
                    success: false,
                    error: "This report is assigned to another moderator"
                });
            }

            let targetAccountId;

            if (report.post_id) {
                const target =
                    await client.query(
                        `SELECT account_id
                         FROM posts
                         WHERE id = $1`,
                        [report.post_id]
                    );

                if (target.rowCount === 0) {
                    await rollbackModeration(client, transactionState);

                    return res.status(404).json({
                        success: false,
                        error:
                            "Reported post no longer exists"
                    });
                }

                targetAccountId =
                    target.rows[0].account_id;
            }

            else if (report.comment_id) {
                const target =
                    await client.query(
                        `SELECT account_id
                         FROM comments
                         WHERE id = $1`,
                        [report.comment_id]
                    );

                if (target.rowCount === 0) {
                    await rollbackModeration(client, transactionState);

                    return res.status(404).json({
                        success: false,
                        error:
                            "Reported comment no longer exists"
                    });
                }

                targetAccountId =
                    target.rows[0].account_id;
            }

            else if (report.reel_id) {
                const target =
                    await client.query(
                        `SELECT account_id
                         FROM reels
                         WHERE id = $1`,
                        [report.reel_id]
                    );

                if (target.rowCount === 0) {
                    await rollbackModeration(client, transactionState);

                    return res.status(404).json({
                        success: false,
                        error:
                            "Reported Reel no longer exists"
                    });
                }

                targetAccountId =
                    target.rows[0].account_id;
            }

            else if (report.reel_comment_id) {
                const target =
                    await client.query(
                        `SELECT account_id
                         FROM reel_comments
                         WHERE id = $1`,
                        [report.reel_comment_id]
                    );

                if (target.rowCount === 0) {
                    await rollbackModeration(client, transactionState);

                    return res.status(404).json({
                        success: false,
                        error:
                            "Reported Reel comment no longer exists"
                    });
                }

                targetAccountId =
                    target.rows[0].account_id;
            }

            else {
                await rollbackModeration(client, transactionState);

                return res.status(409).json({
                    success: false,
                    error:
                        "Report has no valid content target"
                });
            }

            if (targetAccountId === req.moderator.accountId) {
                await rollbackModeration(client, transactionState);

                return res.status(400).json({
                    success: false,
                    error: "You cannot suspend your own account"
                });
            }

            const accountResult = await client.query(
                `SELECT
                    id,
                    status,
                    role,
                    suspended_until
                 FROM accounts
                 WHERE id = $1
                 FOR UPDATE`,
                [targetAccountId]
            );

            if (accountResult.rowCount === 0) {
                await rollbackModeration(client, transactionState);

                return res.status(404).json({
                    success: false,
                    error: "Target account no longer exists"
                });
            }

            const targetAccount = accountResult.rows[0];

            if (targetAccount.role === "admin") {
                await rollbackModeration(client, transactionState);

                return res.status(403).json({
                    success: false,
                    error: "Administrator accounts cannot be suspended through report moderation"
                });
            }

            if (
                targetAccount.role === "moderator" &&
                req.moderator.role !== "admin"
            ) {
                await rollbackModeration(client, transactionState);

                return res.status(403).json({
                    success: false,
                    error: "Only an administrator can suspend a moderator"
                });
            }

            if (targetAccount.status !== "active") {
                await rollbackModeration(client, transactionState);

                return res.status(409).json({
                    success: false,
                    error: "Target account is not currently active",
                    status: targetAccount.status
                });
            }

            const suspensionResult = await client.query(
                `UPDATE accounts
                 SET status = 'suspended',
                     suspended_until =
                        NOW() + make_interval(hours => $2::int),
                     auth_version = auth_version + 1,
                     updated_at = NOW()
                 WHERE id = $1
                 RETURNING
                    id,
                    status,
                    suspended_until`,
                [
                    targetAccountId,
                    durationHours
                ]
            );

            // Immediately invalidate all refresh sessions.
            await client.query(
                `DELETE FROM sessions
                 WHERE account_id = $1`,
                [targetAccountId]
            );

            const reportUpdate = await client.query(
                `UPDATE reports
                 SET status = 'resolved',
                     resolution_note = $2,
                     action_taken = 'account_suspended',
                     closed_at = NOW()
                 WHERE id = $1
                 RETURNING
                    id,
                    status,
                    action_taken,
                    resolution_note,
                    closed_at`,
                [
                    reportId,
                    note.trim()
                ]
            );

            const suspended = suspensionResult.rows[0];
            const resolved = reportUpdate.rows[0];

            await client.query(
                `INSERT INTO moderation_actions
                    (
                        moderator_account_id,
                        report_id,
                        target_account_id,
                        post_id,
                        comment_id,
                        reel_id,
                        reel_comment_id,
                        action,
                        note
                    )
                 VALUES (
                    $1,
                    $2,
                    $3,
                    $4,
                    $5,
                    $6,
                    $7,
                    'account_suspended',
                    $8
                 )`,
                [
                    req.moderator.accountId,
                    reportId,
                    targetAccountId,
                    report.post_id,
                    report.comment_id,
                    report.reel_id,
                    report.reel_comment_id,
                    `Suspended for ${durationHours} hour(s). ${note.trim()}`
                ]
            );

            // DSA Art 17: record the account suspension for user transparency
            {
                const tgtType = report.post_id ? 'post' : report.comment_id ? 'comment'
                    : report.reel_id ? 'reel' : 'reel_comment';
                const tgtId = report.post_id || report.comment_id || report.reel_id || report.reel_comment_id;
                await client.query(
                    `INSERT INTO public.basubasa_moderation_transparency
                     (report_id, decision_type, legal_basis, explanation,
                      affected_content_type, affected_content_id,
                      affected_account_id, decided_by_account_id, appeal_available)
                     VALUES ($1, 'account_suspended', 'terms_of_service', $2,
                      $3, $4, $5, $6, true)`,
                     [reportId, `Account suspended after review for ${durationHours} hour(s): ${note.trim()}`,
                     tgtType, tgtId, targetAccountId, req.moderator.accountId]
                 );
            }

            await commitModeration(client, transactionState, req, false);

            return res.json({
                success: true,

                account: {
                    id: suspended.id,
                    status: suspended.status,
                    suspendedUntil:
                        suspended.suspended_until
                },

                report: {
                    id: resolved.id,
                    status: resolved.status,
                    actionTaken:
                        resolved.action_taken,
                    resolutionNote:
                        resolved.resolution_note,
                    closedAt:
                        resolved.closed_at
                }
            });

        } catch (error) {
            await rollbackModeration(client, transactionState, true, error);
            if (sendModerationAuthFailure(res, error, transactionState)) return;

            logFailureSafely('api.route',
                "Moderator account suspension error:",
                error
            );

            return res.status(500).json({
                success: false,
                error: "Could not suspend account"
            });

        } finally {
            if (client) client.release(transactionState.discardError || undefined);
        }
    }
);


// Permanently ban the author of reported content
// POST /api/moderation/reports/:reportId/ban-account
router.post(
    "/reports/:reportId/ban-account",
    requireAuth,
    requireAdmin,
    async (req, res) => {
        const { reportId } = req.params;
        const { note } = req.body;

        if (!isUuid(reportId)) {
            return res.status(400).json({
                success: false,
                error: "Invalid report ID"
            });
        }

        if (
            typeof note !== "string" ||
            !note.trim() ||
            note.trim().length > 2000
        ) {
            return res.status(400).json({
                success: false,
                error: "Moderation note is required and cannot exceed 2000 characters"
            });
        }

        let client;

        const transactionState = { discardError: null, began: false, commitAttempted: false, committed: false, rollbackAttempted: false };

        try {
            client = await pool.connect();
            await client.query("BEGIN");
            transactionState.began = true;
            await reportWriterCoordination(client, {reportId, user:req.user, role:req.admin, adminOnly:true, removeContent:false});
            await assertModerationActorInTransaction(client, req, true);

            const reportResult = await client.query(
                `SELECT
                    id,
                    post_id,
                    comment_id,
                    reel_id,
                    reel_comment_id,
                    status,
                    reviewed_by_account_id
                 FROM reports
                 WHERE id = $1
                 FOR UPDATE`,
                [reportId]
            );

            if (reportResult.rowCount === 0) {
                await rollbackModeration(client, transactionState);

                return res.status(404).json({
                    success: false,
                    error: "Report not found"
                });
            }

            const report = reportResult.rows[0];

            if (!hasExactlyOneReportTarget(report)) {
                await rollbackModeration(client, transactionState);
                return res.status(409).json({
                    success: false,
                    error: "Report has an invalid content target"
                });
            }


            if (report.status !== "reviewing") {
                await rollbackModeration(client, transactionState);

                return res.status(409).json({
                    success: false,
                    error: "Report is not currently being reviewed",
                    status: report.status
                });
            }

            if (
                report.reviewed_by_account_id !==
                req.admin.accountId
            ) {
                await rollbackModeration(client, transactionState);

                return res.status(403).json({
                    success: false,
                    error: "This report is assigned to another moderator"
                });
            }

            let targetAccountId;

            if (report.post_id) {
                const target =
                    await client.query(
                        `SELECT account_id
                         FROM posts
                         WHERE id = $1`,
                        [report.post_id]
                    );

                if (target.rowCount === 0) {
                    await rollbackModeration(client, transactionState);

                    return res.status(404).json({
                        success: false,
                        error:
                            "Reported post no longer exists"
                    });
                }

                targetAccountId =
                    target.rows[0].account_id;
            }

            else if (report.comment_id) {
                const target =
                    await client.query(
                        `SELECT account_id
                         FROM comments
                         WHERE id = $1`,
                        [report.comment_id]
                    );

                if (target.rowCount === 0) {
                    await rollbackModeration(client, transactionState);

                    return res.status(404).json({
                        success: false,
                        error:
                            "Reported comment no longer exists"
                    });
                }

                targetAccountId =
                    target.rows[0].account_id;
            }

            else if (report.reel_id) {
                const target =
                    await client.query(
                        `SELECT account_id
                         FROM reels
                         WHERE id = $1`,
                        [report.reel_id]
                    );

                if (target.rowCount === 0) {
                    await rollbackModeration(client, transactionState);

                    return res.status(404).json({
                        success: false,
                        error:
                            "Reported Reel no longer exists"
                    });
                }

                targetAccountId =
                    target.rows[0].account_id;
            }

            else if (report.reel_comment_id) {
                const target =
                    await client.query(
                        `SELECT account_id
                         FROM reel_comments
                         WHERE id = $1`,
                        [report.reel_comment_id]
                    );

                if (target.rowCount === 0) {
                    await rollbackModeration(client, transactionState);

                    return res.status(404).json({
                        success: false,
                        error:
                            "Reported Reel comment no longer exists"
                    });
                }

                targetAccountId =
                    target.rows[0].account_id;
            }

            else {
                await rollbackModeration(client, transactionState);

                return res.status(409).json({
                    success: false,
                    error:
                        "Report has no valid content target"
                });
            }

            if (targetAccountId === req.admin.accountId) {
                await rollbackModeration(client, transactionState);

                return res.status(400).json({
                    success: false,
                    error: "You cannot ban your own account"
                });
            }

            const accountResult = await client.query(
                `SELECT id, status, role
                 FROM accounts
                 WHERE id = $1
                 FOR UPDATE`,
                [targetAccountId]
            );

            if (accountResult.rowCount === 0) {
                await rollbackModeration(client, transactionState);

                return res.status(404).json({
                    success: false,
                    error: "Target account no longer exists"
                });
            }

            const targetAccount = accountResult.rows[0];

            if (targetAccount.role === "admin") {
                await rollbackModeration(client, transactionState);

                return res.status(403).json({
                    success: false,
                    error: "Administrator accounts cannot be banned through report moderation"
                });
            }

            if (
                !["active", "restricted", "suspended"].includes(
                    targetAccount.status
                )
            ) {
                await rollbackModeration(client, transactionState);

                return res.status(409).json({
                    success: false,
                    error: "Target account cannot currently be banned",
                    status: targetAccount.status
                });
            }

            const bannedResult = await client.query(
                `UPDATE accounts
                 SET status = 'banned',
                     suspended_until = NULL,
                     auth_version = auth_version + 1,
                     updated_at = NOW()
                 WHERE id = $1
                 RETURNING id, status`,
                [targetAccountId]
            );

            // Immediately revoke every refresh session.
            await client.query(
                `DELETE FROM sessions
                 WHERE account_id = $1`,
                [targetAccountId]
            );

            const reportUpdate = await client.query(
                `UPDATE reports
                 SET status = 'resolved',
                     resolution_note = $2,
                     action_taken = 'account_banned',
                     closed_at = NOW()
                 WHERE id = $1
                 RETURNING
                    id,
                    status,
                    action_taken,
                    resolution_note,
                    closed_at`,
                [
                    reportId,
                    note.trim()
                ]
            );

            await client.query(
                `INSERT INTO moderation_actions
                    (
                        moderator_account_id,
                        report_id,
                        target_account_id,
                        post_id,
                        comment_id,
                        reel_id,
                        reel_comment_id,
                        action,
                        note
                    )
                 VALUES (
                    $1,
                    $2,
                    $3,
                    $4,
                    $5,
                    $6,
                    $7,
                    'account_banned',
                    $8
                 )`,
                [
                    req.admin.accountId,
                    reportId,
                    targetAccountId,
                    report.post_id,
                    report.comment_id,
                    report.reel_id,
                    report.reel_comment_id,
                    note.trim()
                ]
            );

            await commitModeration(client, transactionState, req, true);

            const banned = bannedResult.rows[0];
            const resolved = reportUpdate.rows[0];

            return res.json({
                success: true,

                account: {
                    id: banned.id,
                    status: banned.status
                },

                report: {
                    id: resolved.id,
                    status: resolved.status,
                    actionTaken: resolved.action_taken,
                    resolutionNote: resolved.resolution_note,
                    closedAt: resolved.closed_at
                }
            });

        } catch (error) {
            await rollbackModeration(client, transactionState, true, error);
            if (sendModerationAuthFailure(res, error, transactionState)) return;

            logFailureSafely('api.route',
                "Moderator account ban error:",
                error
            );

            return res.status(500).json({
                success: false,
                error: "Could not ban account"
            });

        } finally {
            if (client) client.release(transactionState.discardError || undefined);
        }
    }
);


// Restore a permanently banned account
// POST /api/moderation/accounts/:accountId/unban
router.post(
    "/accounts/:accountId/unban",
    requireAuth,
    requireAdmin,
    async (req, res) => {
        const { accountId } = req.params;
        const { note } = req.body;

        if (!isUuid(accountId)) {
            return res.status(400).json({
                success: false,
                error: "Invalid account ID"
            });
        }

        if (
            typeof note !== "string" ||
            !note.trim() ||
            note.trim().length > 2000
        ) {
            return res.status(400).json({
                success: false,
                error: "Administrative note is required and cannot exceed 2000 characters"
            });
        }

        let client;

        const transactionState = { discardError: null, began: false, commitAttempted: false, committed: false, rollbackAttempted: false };

        try {
            client = await pool.connect();
            await client.query("BEGIN");
            transactionState.began = true;
            await acquireCommentV2AccountScopedGate(client, [req.admin.accountId, accountId]);
            await assertModerationActorInTransaction(client, req, true);

            const accountResult = await client.query(
                `SELECT
                    id,
                    status,
                    role
                 FROM accounts
                 WHERE id = $1
                 FOR UPDATE`,
                [accountId]
            );

            if (accountResult.rowCount === 0) {
                await rollbackModeration(client, transactionState);

                return res.status(404).json({
                    success: false,
                    error: "Account not found"
                });
            }

            const account = accountResult.rows[0];

            if (account.status !== "banned") {
                await rollbackModeration(client, transactionState);

                return res.status(409).json({
                    success: false,
                    error: "Account is not banned",
                    status: account.status
                });
            }

            const restoredResult = await client.query(
                `UPDATE accounts
                 SET status = 'active',
                     suspended_until = NULL,
                     auth_version = auth_version + 1,
                     updated_at = NOW()
                 WHERE id = $1
                 RETURNING
                    id,
                    status,
                    role,
                    auth_version`,
                [accountId]
            );

            // Defensive cleanup: no old refresh session should survive.
            await client.query(
                `DELETE FROM sessions
                 WHERE account_id = $1`,
                [accountId]
            );

            await client.query(
                `INSERT INTO moderation_actions
                    (
                        moderator_account_id,
                        target_account_id,
                        action,
                        note
                    )
                 VALUES (
                    $1,
                    $2,
                    'account_unbanned',
                    $3
                 )`,
                [
                    req.admin.accountId,
                    accountId,
                    note.trim()
                ]
            );

            await commitModeration(client, transactionState, req, true);

            const restored = restoredResult.rows[0];

            return res.json({
                success: true,

                account: {
                    id: restored.id,
                    status: restored.status,
                    role: restored.role,
                    authVersion: restored.auth_version
                }
            });

        } catch (error) {
            await rollbackModeration(client, transactionState, true, error);
            if (sendModerationAuthFailure(res, error, transactionState)) return;

            logFailureSafely('api.route',"Admin account unban error:", error);

            return res.status(500).json({
                success: false,
                error: "Could not unban account"
            });

        } finally {
            if (client) client.release(transactionState.discardError || undefined);
        }
    }
);


// Restrict the author of reported content
// Restricted users may log in and browse, but public write actions are blocked.
// POST /api/moderation/reports/:reportId/restrict-account
router.post(
    "/reports/:reportId/restrict-account",
    requireAuth,
    requireModerator,
    async (req, res) => {
        const { reportId } = req.params;
        const { note } = req.body;

        if (!isUuid(reportId)) {
            return res.status(400).json({
                success: false,
                error: "Invalid report ID"
            });
        }

        if (
            typeof note !== "string" ||
            !note.trim() ||
            note.trim().length > 2000
        ) {
            return res.status(400).json({
                success: false,
                error: "Moderation note is required and cannot exceed 2000 characters"
            });
        }

        let client;

        const transactionState = { discardError: null, began: false, commitAttempted: false, committed: false, rollbackAttempted: false };

        try {
            client = await pool.connect();
            await client.query("BEGIN");
            transactionState.began = true;
            await reportWriterCoordination(client, {reportId, user:req.user, role:req.moderator, adminOnly:false, removeContent:false});
            await assertModerationActorInTransaction(client, req, false);

            const reportResult = await client.query(
                `SELECT
                    id,
                    post_id,
                    comment_id,
                    reel_id,
                    reel_comment_id,
                    status,
                    reviewed_by_account_id
                 FROM reports
                 WHERE id = $1
                 FOR UPDATE`,
                [reportId]
            );

            if (reportResult.rowCount === 0) {
                await rollbackModeration(client, transactionState);

                return res.status(404).json({
                    success: false,
                    error: "Report not found"
                });
            }

            const report = reportResult.rows[0];

            if (!hasExactlyOneReportTarget(report)) {
                await rollbackModeration(client, transactionState);
                return res.status(409).json({
                    success: false,
                    error: "Report has an invalid content target"
                });
            }


            if (report.status !== "reviewing") {
                await rollbackModeration(client, transactionState);

                return res.status(409).json({
                    success: false,
                    error: "Report is not currently being reviewed",
                    status: report.status
                });
            }

            if (
                report.reviewed_by_account_id !==
                req.moderator.accountId
            ) {
                await rollbackModeration(client, transactionState);

                return res.status(403).json({
                    success: false,
                    error: "This report is assigned to another moderator"
                });
            }

            let targetAccountId;

            if (report.post_id) {
                const target =
                    await client.query(
                        `SELECT account_id
                         FROM posts
                         WHERE id = $1`,
                        [report.post_id]
                    );

                if (target.rowCount === 0) {
                    await rollbackModeration(client, transactionState);

                    return res.status(404).json({
                        success: false,
                        error:
                            "Reported post no longer exists"
                    });
                }

                targetAccountId =
                    target.rows[0].account_id;
            }

            else if (report.comment_id) {
                const target =
                    await client.query(
                        `SELECT account_id
                         FROM comments
                         WHERE id = $1`,
                        [report.comment_id]
                    );

                if (target.rowCount === 0) {
                    await rollbackModeration(client, transactionState);

                    return res.status(404).json({
                        success: false,
                        error:
                            "Reported comment no longer exists"
                    });
                }

                targetAccountId =
                    target.rows[0].account_id;
            }

            else if (report.reel_id) {
                const target =
                    await client.query(
                        `SELECT account_id
                         FROM reels
                         WHERE id = $1`,
                        [report.reel_id]
                    );

                if (target.rowCount === 0) {
                    await rollbackModeration(client, transactionState);

                    return res.status(404).json({
                        success: false,
                        error:
                            "Reported Reel no longer exists"
                    });
                }

                targetAccountId =
                    target.rows[0].account_id;
            }

            else if (report.reel_comment_id) {
                const target =
                    await client.query(
                        `SELECT account_id
                         FROM reel_comments
                         WHERE id = $1`,
                        [report.reel_comment_id]
                    );

                if (target.rowCount === 0) {
                    await rollbackModeration(client, transactionState);

                    return res.status(404).json({
                        success: false,
                        error:
                            "Reported Reel comment no longer exists"
                    });
                }

                targetAccountId =
                    target.rows[0].account_id;
            }

            else {
                await rollbackModeration(client, transactionState);

                return res.status(409).json({
                    success: false,
                    error:
                        "Report has no valid content target"
                });
            }

            if (targetAccountId === req.moderator.accountId) {
                await rollbackModeration(client, transactionState);

                return res.status(400).json({
                    success: false,
                    error: "You cannot restrict your own account"
                });
            }

            const accountResult = await client.query(
                `SELECT id, status, role
                 FROM accounts
                 WHERE id = $1
                 FOR UPDATE`,
                [targetAccountId]
            );

            if (accountResult.rowCount === 0) {
                await rollbackModeration(client, transactionState);

                return res.status(404).json({
                    success: false,
                    error: "Target account no longer exists"
                });
            }

            const targetAccount = accountResult.rows[0];

            if (targetAccount.role === "admin") {
                await rollbackModeration(client, transactionState);

                return res.status(403).json({
                    success: false,
                    error: "Administrator accounts cannot be restricted through report moderation"
                });
            }

            if (
                targetAccount.role === "moderator" &&
                req.moderator.role !== "admin"
            ) {
                await rollbackModeration(client, transactionState);

                return res.status(403).json({
                    success: false,
                    error: "Only an administrator can restrict a moderator"
                });
            }

            if (targetAccount.status !== "active") {
                await rollbackModeration(client, transactionState);

                return res.status(409).json({
                    success: false,
                    error: "Target account is not currently active",
                    status: targetAccount.status
                });
            }

            const restrictedResult = await client.query(
                `UPDATE accounts
                 SET status = 'restricted',
                     suspended_until = NULL,
                     auth_version = auth_version + 1,
                     updated_at = NOW()
                 WHERE id = $1
                 RETURNING
                    id,
                    status,
                    role,
                    auth_version`,
                [targetAccountId]
            );

            // Force the user to authenticate again under restricted status.
            await client.query(
                `DELETE FROM sessions
                 WHERE account_id = $1`,
                [targetAccountId]
            );

            const reportUpdate = await client.query(
                `UPDATE reports
                 SET status = 'resolved',
                     resolution_note = $2,
                     action_taken = 'account_restricted',
                     closed_at = NOW()
                 WHERE id = $1
                 RETURNING
                    id,
                    status,
                    action_taken,
                    resolution_note,
                    closed_at`,
                [
                    reportId,
                    note.trim()
                ]
            );

            await client.query(
                `INSERT INTO moderation_actions
                    (
                        moderator_account_id,
                        report_id,
                        target_account_id,
                        post_id,
                        comment_id,
                        reel_id,
                        reel_comment_id,
                        action,
                        note
                    )
                 VALUES (
                    $1,
                    $2,
                    $3,
                    $4,
                    $5,
                    $6,
                    $7,
                    'account_restricted',
                    $8
                 )`,
                [
                    req.moderator.accountId,
                    reportId,
                    targetAccountId,
                    report.post_id,
                    report.comment_id,
                    report.reel_id,
                    report.reel_comment_id,
                    note.trim()
                ]
            );

            await commitModeration(client, transactionState, req, false);

            const restricted = restrictedResult.rows[0];
            const resolved = reportUpdate.rows[0];

            return res.json({
                success: true,

                account: {
                    id: restricted.id,
                    status: restricted.status,
                    role: restricted.role,
                    authVersion: restricted.auth_version
                },

                report: {
                    id: resolved.id,
                    status: resolved.status,
                    actionTaken: resolved.action_taken,
                    resolutionNote: resolved.resolution_note,
                    closedAt: resolved.closed_at
                }
            });

        } catch (error) {
            await rollbackModeration(client, transactionState, true, error);
            if (sendModerationAuthFailure(res, error, transactionState)) return;

            logFailureSafely('api.route',
                "Moderator account restriction error:",
                error
            );

            return res.status(500).json({
                success: false,
                error: "Could not restrict account"
            });

        } finally {
            if (client) client.release(transactionState.discardError || undefined);
        }
    }
);


// Remove a moderation restriction from an account
// POST /api/moderation/accounts/:accountId/unrestrict
router.post(
    "/accounts/:accountId/unrestrict",
    requireAuth,
    requireAdmin,
    async (req, res) => {
        const { accountId } = req.params;
        const { note } = req.body;

        if (!isUuid(accountId)) {
            return res.status(400).json({
                success: false,
                error: "Invalid account ID"
            });
        }

        if (
            typeof note !== "string" ||
            !note.trim() ||
            note.trim().length > 2000
        ) {
            return res.status(400).json({
                success: false,
                error: "Administrative note is required and cannot exceed 2000 characters"
            });
        }

        let client;

        const transactionState = { discardError: null, began: false, commitAttempted: false, committed: false, rollbackAttempted: false };

        try {
            client = await pool.connect();
            await client.query("BEGIN");
            transactionState.began = true;
            await acquireCommentV2AccountScopedGate(client, [req.admin.accountId, accountId]);
            await assertModerationActorInTransaction(client, req, true);

            const accountResult = await client.query(
                `SELECT
                    id,
                    status,
                    role
                 FROM accounts
                 WHERE id = $1
                 FOR UPDATE`,
                [accountId]
            );

            if (accountResult.rowCount === 0) {
                await rollbackModeration(client, transactionState);

                return res.status(404).json({
                    success: false,
                    error: "Account not found"
                });
            }

            const account = accountResult.rows[0];

            if (account.status !== "restricted") {
                await rollbackModeration(client, transactionState);

                return res.status(409).json({
                    success: false,
                    error: "Account is not restricted",
                    status: account.status
                });
            }

            const restoredResult = await client.query(
                `UPDATE accounts
                 SET status = 'active',
                     suspended_until = NULL,
                     auth_version = auth_version + 1,
                     updated_at = NOW()
                 WHERE id = $1
                 RETURNING
                    id,
                    status,
                    role,
                    auth_version`,
                [accountId]
            );

            // Revoke any tokens issued while the account was restricted.
            await client.query(
                `DELETE FROM sessions
                 WHERE account_id = $1`,
                [accountId]
            );

            await client.query(
                `INSERT INTO moderation_actions
                    (
                        moderator_account_id,
                        target_account_id,
                        action,
                        note
                    )
                 VALUES (
                    $1,
                    $2,
                    'account_unrestricted',
                    $3
                 )`,
                [
                    req.admin.accountId,
                    accountId,
                    note.trim()
                ]
            );

            await commitModeration(client, transactionState, req, true);

            const restored = restoredResult.rows[0];

            return res.json({
                success: true,

                account: {
                    id: restored.id,
                    status: restored.status,
                    role: restored.role,
                    authVersion: restored.auth_version
                }
            });

        } catch (error) {
            await rollbackModeration(client, transactionState, true, error);
            if (sendModerationAuthFailure(res, error, transactionState)) return;

            logFailureSafely('api.route',
                "Admin account unrestrict error:",
                error
            );

            return res.status(500).json({
                success: false,
                error: "Could not remove account restriction"
            });

        } finally {
            if (client) client.release(transactionState.discardError || undefined);
        }
    }
);


// View moderation audit history
// GET /api/moderation/actions
router.get(
    "/actions",
    requireAuth,
    requireAdmin,
    async (req, res) => {
        const allowedActions = new Set([
            "report_claimed",
            "report_resolved",
            "report_dismissed",
            "content_removed",
            "account_restricted",
            "account_suspended",
            "account_banned",
            "account_unbanned",
            "account_unrestricted"
        ]);

        const action =
            typeof req.query.action === "string"
                ? req.query.action.trim()
                : null;

        if (action && !allowedActions.has(action)) {
            return res.status(400).json({
                success: false,
                error: "Invalid moderation action"
            });
        }

        const moderatorAccountId =
            typeof req.query.moderatorAccountId === "string"
                ? req.query.moderatorAccountId.trim()
                : null;

        const targetAccountId =
            typeof req.query.targetAccountId === "string"
                ? req.query.targetAccountId.trim()
                : null;

        const reportId =
            typeof req.query.reportId === "string"
                ? req.query.reportId.trim()
                : null;

        for (const [name, value] of [
            ["moderatorAccountId", moderatorAccountId],
            ["targetAccountId", targetAccountId],
            ["reportId", reportId]
        ]) {
            if (value && !isUuid(value)) {
                return res.status(400).json({
                    success: false,
                    error: `Invalid ${name}`
                });
            }
        }

        const requestedLimit = Number(req.query.limit || 20);

        const limit =
            Number.isInteger(requestedLimit) &&
            requestedLimit >= 1 &&
            requestedLimit <= 100
                ? requestedLimit
                : 20;

        let cursor = null;

        if (req.query.cursor) {
            cursor = decodeCursor(req.query.cursor);

            if (
                !cursor ||
                Number.isNaN(Date.parse(cursor.t)) ||
                !isUuid(cursor.id)
            ) {
                return res.status(400).json({
                    success: false,
                    error: "Invalid cursor"
                });
            }
        }

        const values = [];
        const conditions = [];

        if (action) {
            values.push(action);
            conditions.push(
                `ma.action = $${values.length}`
            );
        }

        if (moderatorAccountId) {
            values.push(moderatorAccountId);
            conditions.push(
                `ma.moderator_account_id = $${values.length}::uuid`
            );
        }

        if (targetAccountId) {
            values.push(targetAccountId);
            conditions.push(
                `ma.target_account_id = $${values.length}::uuid`
            );
        }

        if (reportId) {
            values.push(reportId);
            conditions.push(
                `ma.report_id = $${values.length}::uuid`
            );
        }

        if (cursor) {
            values.push(cursor.t);
            const timeIndex = values.length;

            values.push(cursor.id);
            const idIndex = values.length;

            conditions.push(
                `(ma.created_at, ma.id) <
                 ($${timeIndex}::timestamptz, $${idIndex}::uuid)`
            );
        }

        values.push(limit + 1);
        const limitIndex = values.length;

        const where =
            conditions.length > 0
                ? `WHERE ${conditions.join(" AND ")}`
                : "";

        try {
            const result = await pool.query(
                `SELECT
                    ma.id,
                    ma.moderator_account_id,
                    ma.report_id,
                    ma.target_account_id,
                    ma.post_id,
                    ma.comment_id,
                    ma.reel_id,
                    ma.reel_comment_id,
                    ma.action,
                    ma.note,
                    ma.created_at,

                    to_char(
                        ma.created_at AT TIME ZONE 'UTC',
                        'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
                    ) AS cursor_created_at,

                    moderator.role AS moderator_role,
                    mnp.username AS moderator_username,

                    target.status AS target_account_status,
                    target.role AS target_account_role

                 FROM moderation_actions ma

                 LEFT JOIN accounts moderator
                    ON moderator.id = ma.moderator_account_id

                 LEFT JOIN normal_profiles mnp
                    ON mnp.account_id = ma.moderator_account_id

                 LEFT JOIN accounts target
                    ON target.id = ma.target_account_id

                 ${where}

                 ORDER BY
                    ma.created_at DESC,
                    ma.id DESC

                 LIMIT $${limitIndex}`,
                values
            );

            const hasMore =
                result.rows.length > limit;

            const rows =
                result.rows.slice(0, limit);

            const actions = rows.map((row) => ({
                id: row.id,

                action: row.action,
                note: row.note,

                moderator: {
                    accountId:
                        row.moderator_account_id,
                    role:
                        row.moderator_role,
                    username:
                        row.moderator_username
                },

                targetAccountId:
                    row.target_account_id,

                targetAccount: row.target_account_id
                    ? {
                        status:
                            row.target_account_status,
                        role:
                            row.target_account_role
                    }
                    : null,

                reportId:
                    row.report_id,

                postId:
                    row.post_id,

                commentId:
                    row.comment_id,

                reelId:
                    row.reel_id,

                reelCommentId:
                    row.reel_comment_id,

                createdAt:
                    row.created_at
            }));

            const last =
                rows[rows.length - 1];

            return res.json({
                success: true,

                actions,

                pagination: {
                    hasMore,

                    nextCursor:
                        hasMore && last
                            ? encodeCursor(
                                last.cursor_created_at,
                                last.id
                            )
                            : null
                }
            });

        } catch (error) {
            logFailureSafely('api.route',
                "Load moderation history error:",
                error
            );

            return res.status(500).json({
                success: false,
                error: "Could not load moderation history"
            });
        }
    }
);


module.exports = router;
