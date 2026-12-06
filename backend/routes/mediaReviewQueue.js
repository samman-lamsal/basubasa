"use strict";
const {logError:logFailureSafely}=require('../services/safeErrorLog');


const express = require("express");
const pool = require("../db");
const { pendingStoryVideoSQL } = require("../services/storyReviewEligibility");
const { reviewableMutedRenditionSQL } = require("../services/mutedRenditionReviewEligibility");
const requireAuth = require("../middleware/auth");
const requireModerator = require("../middleware/requireModerator");
const r2 = require("../services/r2Storage");
const sendLocalModeratorPreview = require("../services/localModeratorPreview");
const { planPrivateRange, InvalidMediaRange } = require("../services/privateR2Range");
const { pipeline } = require("node:stream/promises");

const router = express.Router();

router.use(requireAuth, requireModerator);

const UUID =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const attached = `
(
    EXISTS (
        SELECT 1 FROM posts p
        WHERE p.media_id = m.id
          AND p.account_id = m.owner_account_id
          AND p.deleted_at IS NULL
          AND (p.expires_at IS NULL OR p.expires_at > NOW())
    )
    OR EXISTS (
        SELECT 1 FROM reels r
        WHERE (r.video_media_id = m.id
               OR r.thumbnail_media_id = m.id)
          AND r.account_id = m.owner_account_id
          AND r.deleted_at IS NULL
    )
    OR EXISTS (
        SELECT 1 FROM normal_profiles np
        WHERE np.avatar_media_id = m.id
          AND np.account_id = m.owner_account_id
    )
    OR (
        ${pendingStoryVideoSQL}
        AND EXISTS (
           SELECT 1 FROM media_safety_jobs j
           WHERE j.media_id = m.id
             AND j.status = 'review'
             AND j.model_provider = 'openai'
             AND j.completed_at IS NOT NULL
             AND j.last_error_code IS NULL
             AND j.result_summary->>'scan_type' = 'sampled_video_frames'
             AND j.result_summary->>'further_review_required' = 'true'
             AND CASE WHEN (j.result_summary->>'frames_scanned') ~ '^(1[0-2]|[1-9])$'
               THEN TRUE ELSE FALSE END
             AND CASE
               WHEN jsonb_typeof(j.result_summary->'review_frame_numbers') = 'array'
               THEN jsonb_array_length(j.result_summary->'review_frame_numbers') = 0
               ELSE FALSE
             END
             AND CASE
               WHEN jsonb_typeof(j.result_summary->'flagged_frame_numbers') = 'array'
               THEN jsonb_array_length(j.result_summary->'flagged_frame_numbers') = 0
               ELSE j.result_summary->'flagged_frame_numbers' IS NULL
             END
        )
    )
    OR ${reviewableMutedRenditionSQL}
)`;

// AI-first policy (REVIEW ONLY): suspected CSAM follows the child-safety escalation process, never this queue or
// its preview. Quarantined media stays listable (metadata only) but its preview is refused below.
const notChildSafety = `(
    NOT EXISTS (SELECT 1 FROM basubasa_scanner_child_receipts cr WHERE cr.media_id = m.id)
    AND NOT EXISTS (SELECT 1 FROM basubasa_child_safety_reports cs WHERE cs.media_id = m.id AND cs.status IN ('urgent','reported','confirmed'))
    AND NOT EXISTS (SELECT 1 FROM basubasa_media_auto_decisions ce WHERE ce.media_id = m.id AND ce.decision = 'child_safety_escalation')
)`;
const quarantined = `EXISTS (SELECT 1 FROM basubasa_media_auto_decisions qd WHERE qd.media_id = m.id AND qd.decision = 'quarantine')`;
// Moderator context: scan status, latest automated decision, account risk signals and the attached content target.
const enrichedColumns = `
    j.status AS scan_status, j.result_summary->'triggered_categories' AS scan_categories,
    j.result_summary->>'frames_scanned' AS frames_scanned, j.model_version AS scan_model, j.completed_at AS scanned_at,
    d.decision AS auto_decision, d.severity AS auto_severity, d.account_risk, d.reasons AS auto_reasons, d.created_at AS decided_at,
    (${quarantined}) AS quarantined,
    a.status AS account_status, a.suspended_until AS account_suspended_until, a.created_at AS account_created_at, a.is_minor AS account_is_minor,
    (SELECT count(*) FROM basubasa_copyright_strikes s WHERE s.account_id = m.owner_account_id AND s.status = 'active')::int AS active_strikes,
    tgt.post_id, tgt.reel_id`;
const enrichedJoins = `
    LEFT JOIN media_safety_jobs j ON j.media_id = m.id
    LEFT JOIN LATERAL (SELECT x.decision, x.severity, x.account_risk, x.reasons, x.created_at FROM basubasa_media_auto_decisions x
                       WHERE x.media_id = m.id ORDER BY x.created_at DESC LIMIT 1) d ON TRUE
    LEFT JOIN LATERAL (SELECT (SELECT p.id FROM posts p WHERE p.media_id = m.id AND p.deleted_at IS NULL LIMIT 1) AS post_id,
                              (SELECT r.id FROM reels r WHERE (r.video_media_id = m.id OR r.thumbnail_media_id = m.id) AND r.deleted_at IS NULL LIMIT 1) AS reel_id) tgt ON TRUE`;
const baseCondition = `
m.storage_provider IN ('r2', 'local')
AND (
    m.storage_provider = 'r2'
    OR NOT EXISTS (
        SELECT 1
        FROM media_safety_legacy_local_allowlist legacy
        WHERE legacy.media_id = m.id
    )
)
AND m.status = 'ready'
AND m.deleted_at IS NULL
AND m.public_delivery_status = 'pending'
-- Account restriction and media moderation are separate gates: a restricted, suspended or banned uploader's pending
-- media stays reviewable (Reject / Escalate / Restrict) and private. Approval still requires an active uploader
-- (routes/mediaReview.js) and public delivery independently requires account eligibility (publicMediaAccess.js).
-- Deactivated and pending-deletion accounts remain owned by the erasure/lifecycle paths.
AND a.status IN ('active', 'restricted', 'suspended', 'banned')
AND a.deactivated_at IS NULL
AND a.deletion_requested_at IS NULL
AND ${attached}
AND ${notChildSafety}`;

// Pending cloud media for authenticated moderators.
router.get("/queue", async (req, res) => {
    res.set("Cache-Control", "no-store");

    const limit = Math.min(
        50, Math.max(1, Number(req.query.limit) || 20)
    );

    const offset = Math.min(
        1000, Math.max(0, Number(req.query.offset) || 0)
    );

    if (!Number.isInteger(limit) || !Number.isInteger(offset)) {
        return res.status(400).json({
            success: false,
            error: "Invalid pagination"
        });
    }

    try {
        // view=reported: already-published media whose content has an open report (re-review / revoke).
        const reported = req.query.view === "reported";
        const result = await pool.query(
            reported
            ? `SELECT m.id, m.owner_account_id, m.storage_provider, m.media_type, m.purpose, m.mime_type,
                      m.size_bytes, m.created_at, ${enrichedColumns},
                      (SELECT count(*) FROM reports rp LEFT JOIN posts po ON po.id = rp.post_id LEFT JOIN reels re ON re.id = rp.reel_id
                        WHERE rp.status IN ('pending','reviewing') AND (po.media_id = m.id OR re.video_media_id = m.id OR re.thumbnail_media_id = m.id))::int AS open_reports
               FROM media_assets m JOIN accounts a ON a.id = m.owner_account_id ${enrichedJoins}
               WHERE m.public_delivery_status = 'approved' AND m.deleted_at IS NULL AND ${notChildSafety}
                 AND EXISTS (SELECT 1 FROM reports rp LEFT JOIN posts po ON po.id = rp.post_id LEFT JOIN reels re ON re.id = rp.reel_id
                             WHERE rp.status IN ('pending','reviewing') AND (po.media_id = m.id OR re.video_media_id = m.id OR re.thumbnail_media_id = m.id))
               ORDER BY m.created_at ASC, m.id ASC LIMIT $1 OFFSET $2`
            : `SELECT m.id, m.owner_account_id,
                    m.storage_provider, m.media_type,
                    m.purpose, m.mime_type,
                    m.size_bytes, m.created_at, ${enrichedColumns}
             FROM media_assets m
             JOIN accounts a ON a.id = m.owner_account_id ${enrichedJoins}
             WHERE ${baseCondition}
             ORDER BY (d.severity = 'high') DESC NULLS LAST, m.created_at ASC, m.id ASC
             LIMIT $1 OFFSET $2`,
            [limit, offset]
        );

        return res.json({
            success: true,
            media: result.rows,
            limit,
            offset
        });

    } catch (error) {
        logFailureSafely('api.route',"Review queue error:", error.name);
        return res.status(503).json({
            success: false,
            error: "Review queue unavailable"
        });
    }
});

// Only moderators can preview pending R2 media.
router.get("/:mediaId/preview", async (req, res) => {
    res.set({
        "Cache-Control": "private, no-store, max-age=0",
        "Pragma": "no-cache",
        "Referrer-Policy": "no-referrer",
        "Vary": "Authorization",
        "X-Content-Type-Options": "nosniff",
        "Accept-Ranges": "bytes",
        "Access-Control-Expose-Headers": "Content-Range, Accept-Ranges, Content-Length"
    });

    if (!UUID.test(req.params.mediaId)) {
        return res.status(404).json({
            success: false,
            error: "Media not found"
        });
    }

    try {
        const result = await pool.query(
            `SELECT m.id, m.object_key, m.mime_type,
                    m.media_type, m.storage_provider, m.size_bytes
             FROM media_assets m
             JOIN accounts a ON a.id = m.owner_account_id
             WHERE m.id = $1
               AND ${baseCondition}
             LIMIT 1`,
            [req.params.mediaId]
        );

        if (!result.rows.length) {
            return res.status(404).json({
                success: false,
                error: "Media not found"
            });
        }

        const media = result.rows[0];
        // Quarantined (dangerous) media is never previewed through the ordinary workflow.
        const q = await pool.query(`SELECT ${quarantined} AS quarantined FROM media_assets m WHERE m.id = $1`, [media.id]);
        if (q.rows[0]?.quarantined === true) {
            return res.status(403).json({ success: false, error: "Preview disabled for quarantined media" });
        }

        if (media.storage_provider === "local") {
            return await sendLocalModeratorPreview(
                req, res, media
            );
        }

        // Cloud moderation previews must not expose transferable, signed R2 URLs.
        // `requireAuth` + `requireModerator` above rerun on every Range request.
        const { id, object_key: key, mime_type: mime, media_type: type } = media;
        const candidates = [
            [`posts/images/${id}.webp`, "image/webp", "image", "images"],
            [`avatars/${id}.webp`, "image/webp", "image", "images"],
            [`reels/videos/${id}.mp4`, "video/mp4", "video", "reels"],
            [`reels/thumbnails/${id}.webp`, "image/webp", "image", "reels"]
        ];
        const matched = candidates.find(([expectedKey, expectedMime, expectedType]) =>
            key === expectedKey && mime === expectedMime && type === expectedType
        );
        if (!matched) {
            return res.status(404).json({success:false,error:"Media not found"});
        }
        const kind = matched[3];
        const head = await r2.headObject({kind, key});
        const size = Number(head.ContentLength);
        const recordedSize = Number(media.size_bytes);
        const maxSize = mime === "video/mp4" ? 50_000_000 : 10_000_000;
        if (!Number.isSafeInteger(size) || size < 1 || size > maxSize ||
            size !== recordedSize) {
            throw new Error("Moderation preview size differs from media metadata");
        }
        let plan;
        try {
            plan = planPrivateRange({
                mimeType: mime, size, rangeHeader: req.get("Range")
            });
        } catch (error) {
            if (!(error instanceof InvalidMediaRange)) throw error;
            res.set("Content-Range", `bytes */${size}`);
            return res.sendStatus(416);
        }
        const status = plan.partial ? 206 : 200;
        res.set("Content-Type", mime);
        res.set("Content-Disposition", "inline");
        res.set("Content-Length", String(plan.length));
        if (plan.partial) res.set("Content-Range", plan.contentRange);
        if (req.method === "HEAD") return res.status(status).end();
        const upstream = await r2.getObjectStream({
            kind, key, range:`bytes=${plan.start}-${plan.end}`
        });
        if (!upstream.Body || typeof upstream.Body.pipe !== "function") {
            throw new Error("Unexpected R2 moderation preview body");
        }
        res.status(status);
        await pipeline(upstream.Body, res);

    } catch (error) {
        if (res.headersSent) { res.destroy(error); return; }
        logFailureSafely('api.route',"Review preview error:", error.name);
        return res.status(503).json({
            success: false,
            error: "Preview unavailable"
        });
    }
});

module.exports = router;
