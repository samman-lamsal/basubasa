"use strict";
const {logError:logFailureSafely}=require('./safeErrorLog');


const fs = require("node:fs/promises");
const crypto = require("node:crypto");
const { constants } = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");

const pool = require("../db");
const { recoverExpiredProcessingLeases } = require("./mediaSafetyLeaseRecovery");
const { pendingStoryVideoSQL } = require("./storyReviewEligibility");
const { preparedMutedRenditionSQL } = require("./mutedRenditionReviewEligibility");
const { moderateImageBuffer } = require("./openaiModeration");
const { reviewMediaStorageBinding } = require("./reviewMediaStorageBinding");

const exec = promisify(execFile);
const ROOT = "/var/www/basubasa-media";

const MAX_BYTES = 50_000_000;
const MAX_FRAMES = 12;
const MAX_DURATION = 60.5;

async function claimOne({ allowAttestedR2 = false, db = pool } = {}) {
    const result = await db.query(`
        WITH picked AS (
            SELECT j.media_id
            FROM media_safety_jobs j
            JOIN media_assets m ON m.id = j.media_id
            WHERE m.media_type = 'video'
              AND j.next_attempt_at <= NOW()
              -- A missing attested reader must not claim/retry R2 media.
              AND (m.storage_provider = 'local' OR
                   (m.storage_provider = 'r2' AND $1::boolean))
              AND (
                  j.status = 'queued'
                  OR (j.status = 'error' AND j.attempts < 3)
                  OR (
                      j.status = 'processing'
                      AND j.lease_expires_at < NOW()
                      AND j.attempts < 3
                  )
              )
              AND (
                EXISTS (
                  SELECT 1 FROM reels r
                  WHERE r.video_media_id = m.id
                    AND r.account_id = m.owner_account_id
                    AND r.deleted_at IS NULL
                )
                OR ${pendingStoryVideoSQL}
                OR ${preparedMutedRenditionSQL}
              )
            ORDER BY j.next_attempt_at, j.created_at
            FOR UPDATE OF j SKIP LOCKED
            LIMIT 1
        )
        UPDATE media_safety_jobs j
        SET status = 'processing',
            model_provider = NULL,
            model_version = NULL,
            result_summary = '{}'::jsonb,
            completed_at = NULL,
            attempts = j.attempts + 1,
            lease_expires_at = date_trunc('milliseconds', NOW() + INTERVAL '15 minutes'),
            updated_at = NOW()
        FROM picked
        WHERE j.media_id = picked.media_id
        RETURNING j.media_id, j.attempts, j.lease_expires_at
    `, [allowAttestedR2 === true]);

    return result.rows[0] || null;
}

async function getMedia(id, db = pool) {
    const result = await db.query(
        `SELECT m.id, m.purpose, m.owner_account_id, m.object_key, m.storage_provider,
                m.mime_type, m.media_type, m.size_bytes, m.status, m.deleted_at,
                a.status AS account_status
         FROM media_assets m
         JOIN accounts a ON a.id = m.owner_account_id
         WHERE m.id = $1
           AND m.status = 'ready'
           AND m.deleted_at IS NULL
           AND a.status = 'active'
           AND m.media_type = 'video'
           AND m.mime_type = 'video/mp4'
           AND m.storage_provider IN ('local', 'r2')
           AND (
             EXISTS (
               SELECT 1 FROM reels r
               WHERE r.video_media_id = m.id
                 AND r.account_id = m.owner_account_id
                 AND r.deleted_at IS NULL
             )
             OR ${pendingStoryVideoSQL}
                OR ${preparedMutedRenditionSQL}
           )`,
        [id]
    );

    if (result.rowCount !== 1) {
        throw new Error("VideoUnavailable");
    }

    const media = result.rows[0];
    const size = Number(media.size_bytes);

    if (
        !reviewMediaStorageBinding(media) ||
        !Number.isSafeInteger(size) ||
        size < 16 ||
        size > MAX_BYTES
    ) {
        throw new Error("InvalidVideoMetadata");
    }

    return media;
}

async function readPrivateVideo(media, readVerifiedR2Bytes) {
    const expected = Number(media.size_bytes);
    let buffer;

    if (media.storage_provider === "local") {
        const root = await fs.realpath(ROOT);
        const filename = path.resolve(ROOT, media.object_key);
        const resolved = await fs.realpath(filename);

        if (!resolved.startsWith(root + path.sep)) {
            throw new Error("UnsafeLocalVideoPath");
        }

        const handle = await fs.open(
            filename,
            constants.O_RDONLY | constants.O_NOFOLLOW
        );

        try {
            const stat = await handle.stat();

            if (!stat.isFile() || stat.size !== expected) {
                throw new Error("LocalVideoSizeMismatch");
            }

            buffer = await handle.readFile();
        } finally {
            await handle.close();
        }

    } else {
        // No legacy presigned download may feed an approval-capable scan.
        // Only the explicitly injected journal-SHA256 reader is acceptable.
        if (typeof readVerifiedR2Bytes !== "function") {
            const error = new Error("R2 scanner receipt boundary unavailable");
            error.code = "R2ScannerReceiptBoundaryUnaccepted";
            throw error;
        }
        buffer = await readVerifiedR2Bytes(media);
        if (!Buffer.isBuffer(buffer)) {
            throw new Error("AttestedScannerBytesRequired");
        }
    }

    if (
        buffer.length !== expected ||
        buffer.toString("ascii", 4, 8) !== "ftyp"
    ) {
        throw new Error("VideoIntegrityMismatch");
    }

    return buffer;
}

async function scanVideo(media, readVerifiedR2Bytes) {
    let directory;
    let scanSummary;

    try {
        directory = await fs.mkdtemp(
            path.join(os.tmpdir(), "basubasa-reel-scan-")
        );

        const filename = path.join(directory, "private-video.mp4");
        const buffer = await readPrivateVideo(media, readVerifiedR2Bytes);
        // Bind the moderation evidence to the exact private MP4 bytes.
        // Compute before clearing the upload buffer or extracting frames.
        const contentSha256 = crypto.createHash("sha256").update(buffer).digest("hex");
        try {
            await fs.writeFile(filename, buffer, {
                mode: 0o600,
                flag: "wx"
            });
        } finally {
            buffer.fill(0);
        }

        const probe = await exec("ffprobe", [
            "-v", "error",
            "-select_streams", "v:0",
            "-show_entries",
            "format=duration:stream=width,height",
            "-of", "json",
            filename
        ], {
            timeout: 15000,
            maxBuffer: 262144
        });

        const metadata = JSON.parse(probe.stdout);
        const duration = Number(metadata.format?.duration);
        const stream = metadata.streams?.[0];

        if (
            !Number.isFinite(duration) ||
            duration <= 0 ||
            duration > MAX_DURATION ||
            !stream ||
            !Number.isInteger(stream.width) ||
            !Number.isInteger(stream.height) ||
            stream.width < 1 ||
            stream.height < 1 ||
            stream.width > 4096 ||
            stream.height > 4096
        ) {
            throw new Error("UnsupportedVideoProperties");
        }

        const interval = Math.max(
            1,
            Math.ceil(duration / MAX_FRAMES)
        );

        await exec("ffmpeg", [
            "-nostdin",
            "-hide_banner",
            "-loglevel", "error",
            "-threads", "2",
            "-i", filename,
            "-vf",
            `fps=1/${interval},scale=960:-2:force_original_aspect_ratio=decrease`,
            "-frames:v", String(MAX_FRAMES),
            "-q:v", "5",
            path.join(directory, "frame-%03d.jpg")
        ], {
            timeout: 90000,
            maxBuffer: 1000000
        });

        const frames = (await fs.readdir(directory))
            .filter(name => /^frame-\d{3}\.jpg$/.test(name))
            .sort();

        if (frames.length < 1 || frames.length > MAX_FRAMES) {
            throw new Error("InvalidVideoFrameCount");
        }

        const findings=await require('./scanVideoFrameFindings').scanVideoFrameFindings(frames.map(f=>path.join(directory,f)),{readFrame:f=>fs.readFile(f),moderate:moderateImageBuffer});

        return scanSummary = {
            content_sha256: contentSha256,
            scan_type: "sampled_video_frames",
            ...findings,
            // Same field the reviewed R2 scanner writes; every review/delivery reader
            // requires an explicit array (Round 5: clean local videos were undeliverable).
            flagged_frame_numbers: findings.review_frame_numbers,
            sampling_interval_seconds: interval,
            further_review_required: true
        };

    } finally {
        if (directory) {
            await require('./scanVideoFrameFindings').finishVideoEvidence(scanSummary,()=>fs.rm(directory,{recursive:true,force:true}),()=>logFailureSafely('api.service','VideoTemporaryCleanupFailed')); 
        }
    }
}

async function updateClaim(job, sql, extra = [], db = pool) {
    return db.query(
        sql,
        [job.media_id, job.lease_expires_at, ...extra]
    );
}


async function persistVideoScan(job, media, summary, db = pool) {
    if(!Array.isArray(summary?.triggered_categories)||summary.triggered_categories.some(x=>typeof x!=='string')) throw new Error('VideoCategoryEvidenceRequired');
    if (typeof summary?.content_sha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(summary.content_sha256)) {
        throw new Error("ScannedVideoContentDigestRequired");
    }
    const saved = await updateClaim(job, `
        UPDATE media_safety_jobs
        SET status = 'review',
            model_provider = 'openai',
            model_version = 'omni-moderation-latest',
            result_summary = $3::jsonb,
            completed_at = NOW(),
            last_error_code = NULL,
            lease_expires_at = NULL,
            updated_at = NOW()
        WHERE media_id = $1
          AND status = 'processing'
          AND date_trunc('milliseconds', lease_expires_at) = $2::timestamptz
          AND lease_expires_at > clock_timestamp()
          -- Lock and compare the media row to the scanned identity.
          -- A changed owner, object, status or permission fails closed.
          AND EXISTS (
              SELECT 1 FROM media_assets m
              JOIN accounts a ON a.id = m.owner_account_id
              WHERE m.id = $1
                AND m.owner_account_id = $8::uuid
                AND m.object_key = $4::text
                AND m.storage_provider = $5::text
                AND m.purpose = $6::text
                AND m.size_bytes = $7::bigint
                AND m.media_type = 'video'
                AND m.mime_type = 'video/mp4'
                AND m.status = 'ready'
                AND m.deleted_at IS NULL
                AND (a.status = 'active' OR (a.status='restricted' AND ($3::jsonb->'triggered_categories' ? 'sexual/minors')))
              FOR SHARE OF m, a
          )
    `, [
        JSON.stringify(summary),
        media.object_key,
        media.storage_provider,
        media.purpose,
        media.size_bytes,
        media.owner_account_id
    ], db);

    if (saved.rowCount !== 1) {
        throw new Error("VideoJobLeaseLost");
    }
}

async function runOne({ readVerifiedR2Bytes, db = pool, scanVideoImpl = scanVideo } = {}) {
    await require('./scannerChildSafetyBoundary').assertInstalled(db);
    const recovered = await recoverExpiredProcessingLeases(db, "video");
    if (recovered) console.warn("VIDEO EXHAUSTED EXPIRED LEASES:", recovered);
    // Never consume an R2 scan attempt in ordinary cron when no journal-
    // verified R2 reader has been installed. Those jobs remain queued.
    const job = await claimOne({allowAttestedR2: typeof readVerifiedR2Bytes === "function", db});

    if (!job) {
        console.log("NO ELIGIBLE VIDEO JOBS");
        return false;
    }

    console.log("CLAIMED VIDEO JOB:", job.media_id);

    try {
        const media = await getMedia(job.media_id, db);
        const summary = await scanVideoImpl(media, readVerifiedR2Bytes);

        await persistVideoScan(job, media, summary, db);
        // AI-first policy (REVIEW ONLY): specialised CSAM hash check (video-capable provider) then the SQL decision.
        const decision = await require("./mediaAutoModeration").afterScan({
            db, mediaId: job.media_id, contentSha256: summary.content_sha256, mediaType: "video",
            filePath: media.storage_provider === "local" ? path.join(ROOT, media.object_key) : undefined
        });

        console.log(
            "VIDEO FRAMES SCANNED:",
            summary.frames_scanned
        );
        console.log("AUTOMATED DECISION:", decision?.decision || decision?.outcome || "none");

    } catch (error) {
        const code = require('./moderationFailureCode').moderationFailureCode(error);

        if (code === "DailyModerationCapReached") {
            const now = new Date();
            const retry = new Date(Date.UTC(
                now.getUTCFullYear(),
                now.getUTCMonth(),
                now.getUTCDate() + 1,
                0, 5
            ));

            const deferred = await updateClaim(job, `
                UPDATE media_safety_jobs
                SET status = 'queued',
                    model_provider = NULL,
                    model_version = NULL,
                    result_summary = '{}'::jsonb,
                    completed_at = NULL,
                    attempts = GREATEST(0, attempts - 1),
                    next_attempt_at = $3,
                    last_error_code = $4,
                    lease_expires_at = NULL,
                    updated_at = NOW()
                WHERE media_id = $1
                  AND status = 'processing'
                  AND date_trunc('milliseconds', lease_expires_at) = $2::timestamptz
                  AND lease_expires_at > clock_timestamp()
            `, [retry, code], db);

            if (deferred.rowCount !== 1) {
                throw new Error("VideoQuotaDeferralLeaseLost");
            }
            console.log("AI QUOTA REACHED: VIDEO KEPT PENDING");
            return true;
        }

        // A third failed attempt cannot be retried by the claim query.
        // Hold it for independent human review rather than stranding the
        // pending video in an unclaimable error state. No scan result or
        // publication approval is fabricated by this transition.
        const terminal = job.attempts >= 3;

        const failed = await updateClaim(job, `
            UPDATE media_safety_jobs
            SET status = $3,
                model_provider = NULL,
                model_version = NULL,
                result_summary = '{}'::jsonb,
                last_error_code = $4,
                next_attempt_at = NOW() + INTERVAL '15 minutes',
                completed_at = CASE
                    WHEN $5::boolean THEN NOW()
                    ELSE NULL
                END,
                lease_expires_at = NULL,
                updated_at = NOW()
            WHERE media_id = $1
              AND status = 'processing'
              AND date_trunc('milliseconds', lease_expires_at) = $2::timestamptz
              AND lease_expires_at > clock_timestamp()
        `, [
            terminal ? "review" : "error",
            code,
            terminal
        ], db);

        if (failed.rowCount !== 1) {
            throw new Error("VideoFailureLeaseLost");
        }

        logFailureSafely('api.service',"VIDEO SAFETY SCAN FAILED:", code);
        console.log("PUBLICATION STATUS: UNCHANGED");
        throw error;
    }

    return true;
}

// Expose the existing private FFmpeg sampling logic to the review-only
// restricted moderation transaction. The scheduled runOne remains unchanged.
module.exports = { runOne, scanVideo };
