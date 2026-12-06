"use strict";
const {logError:logFailureSafely}=require('../services/safeErrorLog');


const express = require("express");
const crypto = require("node:crypto");

const pool = require("../db");
const { pendingStoryVideoSQL } = require("../services/storyReviewEligibility");
const { reviewableMutedRenditionSQL } = require("../services/mutedRenditionReviewEligibility");
const r2 = require("../services/r2Storage");
const {verifyR2ImageReviewDigest} = require("../services/r2ImageReviewDigest");
const {verifyR2VideoReviewDigest} = require("../services/r2VideoReviewDigest");
const verifyLocalMedia = require("../services/localMediaReviewIntegrity");
const { reviewMediaStorageBinding } = require("../services/reviewMediaStorageBinding");
const requireAuth = require("../middleware/auth");
const requireModerator = require("../middleware/requireModerator");
const isSelfReviewForbidden = require("../services/independentMediaReview");
const {lockMediaReviewAuthorization, assertLiveReviewSession} = require("../services/mediaReviewAuthorization");
const flagOverride = require("../services/mediaFlagOverride");

// Reuse attachment policy at selection and at the final mutation.
// Wall-clock expiry must not freeze at transaction start during storage IO.
const reviewAttachmentSQL = `(
                        EXISTS (
                            SELECT 1 FROM posts p
                            WHERE p.media_id = m.id
                              AND p.account_id = m.owner_account_id
                              AND p.deleted_at IS NULL
                              AND (
                                  p.expires_at IS NULL
                                  OR p.expires_at > clock_timestamp()
                              )
                        )
                        OR EXISTS (
                            SELECT 1 FROM reels r
                            WHERE (
                                r.video_media_id = m.id
                                OR r.thumbnail_media_id = m.id
                            )
                              AND r.account_id = m.owner_account_id
                              AND r.deleted_at IS NULL
                        )
                        OR EXISTS (
                            SELECT 1 FROM normal_profiles np
                            WHERE np.avatar_media_id = m.id
                              AND np.account_id = m.owner_account_id
                        )
                        OR ${pendingStoryVideoSQL}
                        OR ${reviewableMutedRenditionSQL}
                    )`;

const router = express.Router();

const UUID =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

router.post(
    "/:mediaId/:decision",
    requireAuth,
    requireModerator,
    async (req, res) => {
        res.set("Cache-Control", "no-store");

        const { mediaId, decision } = req.params;

        if (!UUID.test(mediaId) ||
            !["approve", "reject", "revoke"].includes(decision)) {
            return res.status(400).json({
                success: false,
                error: "Invalid review request"
            });
        }

        const rawNote = req.body?.note;
        const note = typeof rawNote === "string"
            ? rawNote.trim()
            : null;

        if (
            (rawNote !== undefined &&
                typeof rawNote !== "string") ||
            (note && note.length > 1000) ||
            (decision !== "approve" && !note)
        ) {
            return res.status(400).json({
                success: false,
                error: "Invalid or missing review reason"
            });
        }

        const client = await pool.connect().catch(() => null);

        if (!client) {
            return res.status(503).json({
                success: false,
                error: "Review service unavailable"
            });
        }

        // An uncertain PostgreSQL transaction result must never return a
        // connection to the pool as reusable. In particular, COMMIT transport
        // errors cannot be "fixed" by a subsequent ROLLBACK acknowledgment.
        let transactionOpen = false;
        let rollbackAttempted = false;
        let commitAttempted = false;
        let discardClient = false;

        const rollbackReview = async () => {
            rollbackAttempted = true;
            discardClient = true;
            await client.query("ROLLBACK");
            transactionOpen = false;
            discardClient = false;
        };

        try {
            discardClient = true;
            await client.query("BEGIN");
            transactionOpen = true;
            discardClient = false;
            await client.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
            // Transaction-local safeguards; never leak settings into pooled
            // connections. Configuration errors must roll back before locking.
            await client.query("SET LOCAL lock_timeout = '2s'");
            await client.query("SET LOCAL statement_timeout = '15s'");
            await client.query("SET LOCAL idle_in_transaction_session_timeout = '45s'");

            // Ordered accounts -> actor session -> media. Missing permissions
            // are errors, never a reason to fall back to middleware-only checks.
            const reviewAuthority = await lockMediaReviewAuthorization(client, req.user, mediaId, decision);
            if (!reviewAuthority) {
                await rollbackReview();
                return res.status(404).json({success:false,error:"Media not found"});
            }

            const result = await client.query(
                `SELECT
                    m.id,
                    m.owner_account_id,
                    m.storage_provider,
                    m.status,
                    m.deleted_at,
                    m.public_delivery_approved_at,
                    m.public_delivery_status,
                    m.object_key,
                    m.purpose,
                    m.media_type,
                    m.mime_type,
                    m.size_bytes,
                    a.status AS owner_status,
                    a.deactivated_at AS owner_deactivated_at,
                    a.deletion_requested_at AS owner_deletion_requested_at,
                    ${reviewAttachmentSQL} AS attached
                 FROM media_assets m
                 JOIN accounts a ON a.id = m.owner_account_id
                 WHERE m.id = $1
                 FOR UPDATE OF m`,
                [mediaId]
            );

            if (!result.rows.length) {
                await rollbackReview();
                return res.status(404).json({
                    success: false,
                    error: "Media not found"
                });
            }

            const media = result.rows[0];
            if (media.owner_account_id !== reviewAuthority.ownerAccountId) {
                throw new Error("MEDIA_REVIEW_OWNER_CHANGED");
            }

            // TC63 review-only proposal: no public-delivery approval may
            // occur until the independent-review policy is explicitly active.
            // Leave reject/revoke available to enforce urgent takedowns.
            // This is a safe default, NOT independent production sign-off.
            if (decision === "approve" &&
                process.env.BASUBASA_REQUIRE_INDEPENDENT_MEDIA_REVIEW !== "1") {
                await rollbackReview();
                return res.status(503).json({
                    success: false,
                    error: "Independent media review is not configured"
                });
            }

            // Existing reviewer/owner separation is still enforced when
            // BASUBASA_REQUIRE_INDEPENDENT_MEDIA_REVIEW is set to "1".
            if (isSelfReviewForbidden(
                req.user.id,
                media.owner_account_id
            )) {
                await rollbackReview();

                return res.status(403).json({
                    success: false,
                    error: "Independent media review required"
                });
            }


            // Deny invalid or repeat transitions, including local media.
            const state = media.public_delivery_status;
            const transitionAllowed =
                (decision === "approve" && state === "pending") ||
                (decision === "reject" && state === "pending") ||
                (decision === "revoke" && state === "approved");

            if (!["r2", "local"].includes(media.storage_provider) || !transitionAllowed) {
                await rollbackReview();
                return res.status(409).json({
                    success: false,
                    error: "Invalid media review state transition"
                });
            }

            if (decision === "approve") {
                if (
                    !["r2", "local"].includes(media.storage_provider) ||
                    media.status !== "ready" ||
                    media.deleted_at !== null ||
                    media.owner_status !== "active" ||
                    media.owner_deactivated_at !== null ||
                    media.owner_deletion_requested_at !== null ||
                    !media.attached
                ) {
                    await rollbackReview();
                    return res.status(409).json({
                        success: false,
                        error: "Media is not eligible for approval"
                    });
                }
            }

            // A syntactically plausible key for a *different* media UUID,
            // purpose, or type must never be approved. Enforce this before
            // any storage HEAD, local file reads, or media state updates.
            const reviewBinding = decision === "approve"
                ? reviewMediaStorageBinding(media)
                : null;
            if (decision === "approve" && !reviewBinding) {
                await rollbackReview();
                return res.status(409).json({
                    success: false,
                    error: "Invalid media storage identity"
                });
            }

            // Approval is denied when the private R2 object is missing,
            // corrupt, or inconsistent with its database metadata.
            if (decision === "approve" && media.storage_provider === "r2") {
                const {kind, key} = reviewBinding;
                if (!(Number(media.size_bytes) > 0)) {
                    await rollbackReview();
                    return res.status(409).json({
                        success: false,
                        error: "Invalid media storage metadata"
                    });
                }

                let remote;
                try {
                    remote = await r2.headObject({ kind, key });
                } catch (error) {
                    await rollbackReview();
                    logFailureSafely('api.route',"R2 review verification unavailable:", error.name);
                    return res.status(503).json({
                        success: false,
                        error: "Cloud media verification unavailable"
                    });
                }

                if (Number(remote.ContentLength) !== Number(media.size_bytes) ||
                    remote.ContentType !== media.mime_type) {
                    await rollbackReview();
                    return res.status(409).json({
                        success: false,
                        error: "Cloud media does not match database metadata"
                    });
                }
            }



            // LOCAL_VIDEO_AI_APPROVAL_V1
            // Local images need clear AI results.
            // Local videos need complete, unflagged sampled
            // frame results and explicit human approval.
            if (decision === "approve" &&
                media.storage_provider === "local") {

                if (!["image/webp", "video/mp4"].includes(
                    media.mime_type
                )) {
                    await rollbackReview();

                    return res.status(409).json({
                        success: false,
                        error: "Unsupported local media type"
                    });
                }

                const localSafety = await client.query(
                    `SELECT j.result_summary->>'content_sha256' AS content_sha256
                     FROM media_safety_jobs j
                     WHERE j.media_id = $1
                       AND j.model_provider = 'openai'
                       AND j.completed_at IS NOT NULL
                       AND j.last_error_code IS NULL
                       AND (
                           (
                               $2::text = 'image/webp'
                               AND ((
                               j.status = 'clear'
                               AND j.result_summary->>'flagged'
                                   = 'false'
                               AND CASE
                                   WHEN jsonb_typeof(
                                       j.result_summary->
                                           'triggered_categories'
                                   ) = 'array'
                                   THEN jsonb_array_length(
                                       j.result_summary->
                                           'triggered_categories'
                                   )
                                   ELSE -1
                               END = 0
                               ) OR (
                               -- Mild-flag override: written reason, mild categories only, never quarantined/child.
                               $3::boolean
                               AND ${flagOverride.sqlOverridableScan('j')}
                               AND NOT EXISTS (SELECT 1 FROM basubasa_media_auto_decisions qd
                                   WHERE qd.media_id = j.media_id
                                     AND qd.decision IN ('quarantine', 'child_safety_escalation'))
                               ))
                           )
                           OR
                           (
                               $2::text = 'video/mp4'
                               AND j.status = 'review'
                               AND j.result_summary->>'scan_type'
                                   = 'sampled_video_frames'
                               AND (
                                   j.result_summary->>'frames_scanned'
                               ) ~ '^([1-9]|1[0-2])$'
                               AND j.result_summary->
                                   'further_review_required'
                                   = 'true'::jsonb
                               AND jsonb_typeof(
                                   j.result_summary->
                                       'review_frame_numbers'
                               ) = 'array'
                               AND jsonb_array_length(
                                   j.result_summary->
                                       'review_frame_numbers'
                               ) = 0
                               -- Deny contradictory flagged-frame evidence
                               -- even when the review list is empty.
                               AND CASE
                                   WHEN jsonb_typeof(j.result_summary->'flagged_frame_numbers') = 'array'
                                   THEN jsonb_array_length(j.result_summary->'flagged_frame_numbers') = 0
                                   ELSE j.result_summary->'flagged_frame_numbers' IS NULL
                               END
                           )
                       )
                     `,
                    [mediaId, media.mime_type, flagOverride.validReason(note)]
                );

                if (localSafety.rowCount !== 1) {
                    await rollbackReview();

                    return res.status(409).json({
                        success: false,
                        error: "Approval needs a completed safety scan. A photo the AI flagged only for "
                            + flagOverride.OVERRIDABLE.join(" or ") + " can be approved with a written reason (at least "
                            + flagOverride.MIN_REASON + " characters); other flags cannot be approved."
                    });
                }

                try {
                    await verifyLocalMedia(media, localSafety.rows?.[0]?.content_sha256);
                } catch (error) {
                    await rollbackReview();
                    logFailureSafely('api.route',
                        "Local approval integrity check:",
                        error.name
                    );
                    return res.status(409).json({
                        success: false,
                        error: "Local media integrity check failed"
                    });
                }
            }


            // R2_AI_REVIEW_REQUIRED_V1
            // Cloud image approval requires a completed clear scan.
            // Cloud video approval requires sampled frame scanning,
            // zero flagged frames, and this human review action.
            if (decision === "approve" &&
                media.storage_provider === "r2") {

                const scan = await client.query(
                    `SELECT j.result_summary->>'content_sha256' AS content_sha256
                     FROM media_safety_jobs j
                     WHERE j.media_id = $1
                       AND j.model_provider = 'openai'
                       AND j.completed_at IS NOT NULL
                       AND j.last_error_code IS NULL
                       AND (
                           (
                               $2::text = 'image/webp'
                               AND j.status = 'clear'
                               AND j.result_summary->>'flagged'
                                   = 'false'
                               AND CASE
                                   WHEN jsonb_typeof(
                                       j.result_summary->
                                           'triggered_categories'
                                   ) = 'array'
                                   THEN jsonb_array_length(
                                       j.result_summary->
                                           'triggered_categories'
                                   )
                                   ELSE -1
                               END = 0
                           )
                           OR
                           (
                               $2::text = 'video/mp4'
                               AND j.status = 'review'
                               AND j.result_summary->>'scan_type'
                                   = 'sampled_video_frames'
                               AND (j.result_summary->>'content_sha256')
                                   ~ '^[a-f0-9]{64}$'
                               AND (
                                   j.result_summary->>'frames_scanned'
                               ) ~ '^(1[0-2]|[1-9])$'
                               AND j.result_summary->
                                   'further_review_required'
                                   = 'true'::jsonb
                               AND jsonb_typeof(
                                   j.result_summary->'review_frame_numbers'
                               ) = 'array'
                               AND jsonb_array_length(
                                   j.result_summary->'review_frame_numbers'
                               ) = 0
                               AND CASE
                                   WHEN jsonb_typeof(
                                       j.result_summary->'flagged_frame_numbers'
                                   ) = 'array'
                                   THEN jsonb_array_length(
                                       j.result_summary->'flagged_frame_numbers'
                                   ) = 0
                                   ELSE j.result_summary->'flagged_frame_numbers' IS NULL
                               END
                           )
                       )
                     `,
                    [mediaId, media.mime_type]
                );

                if (scan.rowCount !== 1) {
                    await rollbackReview();

                    return res.status(409).json({
                        success: false,
                        error: "Required clear AI media scan missing"
                    });
                }

                // HEAD length/MIME alone cannot bind approval to scanned bytes.
                if (media.mime_type === "image/webp") {
                    try {
                        await verifyR2ImageReviewDigest({
                            media, binding: reviewBinding, r2,
                            expectedSha256: scan.rows?.[0]?.content_sha256
                        });
                    } catch (error) {
                        await rollbackReview();
                        const unavailable = error?.code === "R2_IMAGE_DIGEST_UNAVAILABLE";
                        return res.status(unavailable ? 503 : 409).json({
                            success: false,
                            error: unavailable
                                ? "Cloud image verification unavailable"
                                : "Cloud image scan content mismatch"
                        });
                    }
                } else if (media.mime_type === "video/mp4") {
                    try {
                        await verifyR2VideoReviewDigest({
                            media, binding: reviewBinding, r2,
                            expectedSha256: scan.rows?.[0]?.content_sha256
                        });
                    } catch (error) {
                        await rollbackReview();
                        const unavailable = error?.code === "R2_VIDEO_DIGEST_UNAVAILABLE";
                        return res.status(unavailable ? 503 : 409).json({
                            success: false,
                            error: unavailable
                                ? "Cloud video verification unavailable"
                                : "Cloud video scan content mismatch"
                        });
                    }
                }
            }

            // Session row locks prevent revocation during this transaction;
            // wall-clock expiry can still occur during storage verification.
            await assertLiveReviewSession(client, req.user);
            const updated = await client.query(
                `UPDATE media_assets m
                 SET public_delivery_status =
                    CASE $2
                        WHEN 'approve' THEN 'approved'
                        WHEN 'reject' THEN 'rejected'
                        ELSE 'revoked'
                    END,
                    public_delivery_approved_at =
                    CASE WHEN $2 = 'approve'
                        THEN NOW()
                        ELSE NULL
                    END
                 WHERE m.id = $1
                   AND ($2 <> 'approve' OR ${reviewAttachmentSQL})
                 RETURNING public_delivery_approved_at`,
                [mediaId, decision]
            );

            // Never approve delivery without proof that exactly one media
            // row transitioned. This is also checked before writing history.
            if (updated.rowCount !== 1 || !Array.isArray(updated.rows) ||
                updated.rows.length !== 1 ||
                (decision === "approve" &&
                    !updated.rows[0]?.public_delivery_approved_at) ||
                (decision !== "approve" &&
                    updated.rows[0]?.public_delivery_approved_at !== null)) {
                throw new Error("MEDIA_REVIEW_TRANSITION_UNVERIFIED");
            }

            const audit = await client.query(
                `INSERT INTO media_delivery_reviews (
                    id, media_id, reviewer_account_id,
                    decision, note
                 ) VALUES ($1, $2, $3, $4, $5)`,
                [
                    crypto.randomUUID(),
                    mediaId,
                    req.user.id,
                    decision,
                    note
                ]
            );

            // The moderator decision and its audit evidence must commit
            // together. Reject unexpected zero-row acknowledgments.
            if (audit.rowCount !== 1) {
                throw new Error("MEDIA_REVIEW_AUDIT_UNVERIFIED");
            }

            commitAttempted = true;
            discardClient = true;
            await client.query("COMMIT");
            transactionOpen = false;
            discardClient = false;

            return res.json({
                success: true,
                mediaId,
                decision,
                approved: updated.rows[0]
                    .public_delivery_approved_at !== null
            });

        } catch (error) {
            if (transactionOpen && !commitAttempted && !rollbackAttempted) {
                try {
                    await rollbackReview();
                } catch (_) {
                    discardClient = true;
                }
            }
            // On COMMIT ambiguity or any failed rollback, dispose the
            // connection; never pretend that the transaction was undone.
            logFailureSafely('api.route',"Media review error:", error.name);

            return res.status(503).json({
                success: false,
                error: "Could not complete media review"
            });
        } finally {
            client.release(discardClient);
        }
    }
);

module.exports = router;
