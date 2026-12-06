"use strict";
const {logError:logFailureSafely}=require('./safeErrorLog');


const fs = require("node:fs/promises");
const { constants } = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const pool = require("../db");
const { recoverExpiredProcessingLeases } = require("./mediaSafetyLeaseRecovery");
const { moderateImageBuffer } = require("./openaiModeration");
const {MAX_SCANNABLE_IMAGE_BYTES} = require("./imageSafetyLimits");
const { reviewMediaStorageBinding } = require("./reviewMediaStorageBinding");

const ROOT = "/var/www/basubasa-media";
const MAX_BYTES = MAX_SCANNABLE_IMAGE_BYTES;

function validateMedia(media) {
    if (
        !media ||
        media.status !== "ready" ||
        media.deleted_at !== null ||
        media.account_status !== "active" ||
        media.media_type !== "image" ||
        media.mime_type !== "image/webp" ||
        !["local", "r2"].includes(media.storage_provider) ||
        !reviewMediaStorageBinding(media) ||
        !Number.isSafeInteger(Number(media.size_bytes)) ||
        Number(media.size_bytes) < 1 ||
        Number(media.size_bytes) > MAX_BYTES
    ) {
        throw new Error("IneligibleMedia");
    }
}

async function readImage(media, readVerifiedR2Bytes) {
    validateMedia(media);

    let data;

    if (media.storage_provider === "local") {
        const filename = path.resolve(ROOT, media.object_key);
        if (!filename.startsWith(ROOT + path.sep)) {
            throw new Error("InvalidLocalPath");
        }

        // Require the file to resolve under the canonical private root.
        // Opening the checked pathname with O_NOFOLLOW rejects a final
        // symlink substituted after realpath (unlike fs.readFile(real)).
        const root = await fs.realpath(ROOT);
        const resolved = await fs.realpath(filename);
        if (!resolved.startsWith(root + path.sep)) {
            throw new Error("UnsafeLocalPath");
        }

        const handle = await fs.open(
            filename,
            constants.O_RDONLY | constants.O_NOFOLLOW
        );
        try {
            const before = await handle.stat();
            if (!before.isFile() || before.size !== Number(media.size_bytes)) {
                throw new Error("LocalSizeMismatch");
            }
            data = await handle.readFile();
            const after = await handle.stat();
            if (!after.isFile() || after.size !== before.size ||
                data.length !== before.size ||
                after.dev !== before.dev || after.ino !== before.ino ||
                after.mtimeMs !== before.mtimeMs ||
                after.ctimeMs !== before.ctimeMs) {
                data.fill(0);
                throw new Error("LocalImageChangedDuringRead");
            }
        } catch (error) {
            if (Buffer.isBuffer(data)) data.fill(0);
            throw error;
        } finally {
            await handle.close();
        }
    } else {
        // An unverified signed-URL GET must never establish a safety result.
        // The accepted scanner process must explicitly inject the restricted,
        // journal-SHA256-attested read adapter; default cron invocation does not.
        if (typeof readVerifiedR2Bytes !== "function") {
            const error = new Error("R2 scanner receipt boundary unavailable");
            error.code = "R2ScannerReceiptBoundaryUnaccepted";
            throw error;
        }
        data = await readVerifiedR2Bytes(media);
        if (!Buffer.isBuffer(data)) {
            throw new Error("AttestedScannerBytesRequired");
        }
    }

    if (data.length !== Number(media.size_bytes)) {
        throw new Error("ImageSizeMismatch");
    }

    return data;
}

async function enqueueImage(mediaId) {
    if (
        !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
            .test(mediaId)
    ) {
        throw new Error("Invalid media ID");
    }

    const result = await pool.query(
        `INSERT INTO media_safety_jobs (media_id)
         SELECT m.id
         FROM media_assets m
         WHERE m.id = $1
           AND m.media_type = 'image'
           AND m.status = 'ready'
           AND m.deleted_at IS NULL
         ON CONFLICT (media_id) DO NOTHING
         RETURNING media_id`,
        [mediaId]
    );

    return result.rowCount === 1;
}

async function claimOne({ allowAttestedR2 = false, db = pool } = {}) {
    const result = await db.query(`
        WITH picked AS (
            SELECT media_id
            FROM media_safety_jobs
            WHERE (
                status = 'queued'
                OR (status = 'error' AND attempts < 3)
                OR (
                    status = 'processing'
                    AND lease_expires_at < NOW()
                    AND attempts < 3
                )
            )
            AND EXISTS (
                SELECT 1
                FROM media_assets safety_media
                WHERE safety_media.id =
                    media_safety_jobs.media_id
                  AND safety_media.media_type = 'image'
                  -- Queued R2 media waits for accepted receipt-bound reads.
                  AND (safety_media.storage_provider = 'local' OR
                       (safety_media.storage_provider = 'r2' AND $1::boolean))
            )
            AND next_attempt_at <= NOW()
            ORDER BY next_attempt_at, created_at
            FOR UPDATE SKIP LOCKED
            LIMIT 1
        )
        UPDATE media_safety_jobs j
        SET status = 'processing',
            model_provider = NULL,
            model_version = NULL,
            result_summary = '{}'::jsonb,
            completed_at = NULL,
            attempts = j.attempts + 1,
            updated_at = NOW(),
            lease_expires_at =
                DATE_TRUNC(
                    'milliseconds',
                    NOW() + INTERVAL '5 minutes'
                )
        FROM picked
        WHERE j.media_id = picked.media_id
        RETURNING
            j.media_id,
            j.attempts,
            j.lease_expires_at
    `, [allowAttestedR2 === true]);

    return result.rows[0] || null;
}


async function persistImageScan(job, media, result, contentSha256, db = pool) {
    if (typeof contentSha256 !== "string" || !/^[a-f0-9]{64}$/.test(contentSha256)) {
        throw new Error("ScannedContentDigestRequired");
    }
    const status =
        result.decision === "candidate_clear" && result.categories?.["sexual/minors"] !== true
            ? "clear"
            : "review";

    // Deliberately store no user image or signed URL.
    const summary = {
        content_sha256: contentSha256,
        flagged: result.flagged,
        triggered_categories:
            Object.entries(result.categories)
                .filter(([, flagged]) => flagged === true)
                .map(([name]) => name)
    };

    const updated = await db.query(
        `UPDATE media_safety_jobs
         SET status = $3,
             model_provider = 'openai',
             model_version = $4,
             result_summary = $5::jsonb,
             last_error_code = NULL,
             completed_at = NOW(),
             updated_at = NOW(),
             lease_expires_at = NULL
         WHERE media_id = $1
           AND status = 'processing'
           AND lease_expires_at = $2
           AND lease_expires_at > clock_timestamp()
           -- A scan cannot certify an object which was replaced or
           -- reassigned while its bytes were being inspected.
           AND EXISTS (
               SELECT 1 FROM media_assets m
               JOIN accounts a ON a.id = m.owner_account_id
               WHERE m.id = $1
                 AND m.owner_account_id = $10::uuid
                 AND m.object_key = $6::text
                 AND m.storage_provider = $7::text
                 AND m.purpose = $8::text
                 AND m.size_bytes = $9::bigint
                 AND m.media_type = 'image'
                 AND m.mime_type = 'image/webp'
                 AND m.status = 'ready'
                 AND m.deleted_at IS NULL
                 AND (a.status = 'active' OR (a.status='restricted' AND ($5::jsonb->'triggered_categories' ? 'sexual/minors')))
               FOR SHARE OF m, a
           )`,
        [
            job.media_id,
            job.lease_expires_at,
            status,
            result.model,
            JSON.stringify(summary),
            media.object_key,
            media.storage_provider,
            media.purpose,
            media.size_bytes,
            media.owner_account_id
        ]
    );

    if (updated.rowCount !== 1) {
        throw new Error("JobLeaseLost");
    }
    return status;
}

async function runOne({ readVerifiedR2Bytes, db = pool, moderateImage = moderateImageBuffer } = {}) {
    await require('./scannerChildSafetyBoundary').assertInstalled(db);
    const recovered = await recoverExpiredProcessingLeases(db, "image");
    if (recovered) console.warn("IMAGE EXHAUSTED EXPIRED LEASES:", recovered);
    // Never consume an R2 scan attempt in ordinary cron when no journal-
    // verified R2 reader has been installed. Those jobs remain queued.
    const job = await claimOne({allowAttestedR2: typeof readVerifiedR2Bytes === "function", db});

    if (!job) {
        console.log("NO ELIGIBLE JOBS");
        return;
    }

    console.log("CLAIMED IMAGE JOB:", job.media_id);

    try {
        const found = await db.query(
            `SELECT m.id, m.owner_account_id, m.object_key,
                    m.storage_provider, m.status,
                    m.media_type, m.mime_type, m.purpose,
                    m.size_bytes, m.deleted_at,
                    a.status AS account_status
             FROM media_assets m
             JOIN accounts a
               ON a.id = m.owner_account_id
             WHERE m.id = $1`,
            [job.media_id]
        );

        if (found.rowCount !== 1) {
            throw new Error("MediaNotFound");
        }

        const image = await readImage(found.rows[0], readVerifiedR2Bytes);
        // Hash the exact bytes passed to moderation, before they are zeroed.
        const contentSha256 = crypto.createHash("sha256").update(image).digest("hex");
        let result, status, decision;
        try {
            result = await moderateImage(image, "image/webp");
            status = await persistImageScan(job, found.rows[0], result, contentSha256, db);
            // AI-first policy (REVIEW ONLY): specialised CSAM hash check on the same bytes, then the SQL decision.
            // Never throws; any failure leaves the media private.
            decision = await require("./mediaAutoModeration").afterScan({
                db, mediaId: job.media_id, contentSha256, mediaType: "image", bytes: image
            });
        } finally {
            // Never keep a second in-memory copy after moderation and hash matching.
            image.fill(0);
        }

        console.log("AI SCAN RESULT:", status.toUpperCase());
        console.log("AUTOMATED DECISION:", decision?.decision || decision?.outcome || "none");

    } catch (error) {
        // Quota exhaustion is not a failed safety scan.
        // Keep the image pending until the next UTC allowance.
        const code = require('./moderationFailureCode').moderationFailureCode(error);
        if (code === "DailyModerationCapReached") {
            const now = new Date();

            const retryAt = new Date(Date.UTC(
                now.getUTCFullYear(),
                now.getUTCMonth(),
                now.getUTCDate() + 1,
                0, 5
            ));

            const deferred = await db.query(
                `UPDATE media_safety_jobs
                 SET status = 'queued',
                     model_provider = NULL,
                     model_version = NULL,
                     result_summary = '{}'::jsonb,
                     completed_at = NULL,
                     attempts = GREATEST(0, attempts - 1),
                     next_attempt_at = $3,
                     last_error_code = 'DailyModerationCapReached',
                     lease_expires_at = NULL,
                     updated_at = NOW()
                 WHERE media_id = $1
                   AND status = 'processing'
                   AND lease_expires_at = $2
                   AND lease_expires_at > clock_timestamp()`,
                [
                    job.media_id,
                    job.lease_expires_at,
                    retryAt
                ]
            );

            if (deferred.rowCount !== 1) {
                throw new Error("ImageQuotaDeferralLeaseLost");
            }

            console.log(
                "AI DAILY LIMIT: IMAGE DEFERRED TO NEXT UTC DAY"
            );

            console.log(
                "MEDIA PUBLICATION STATUS: UNCHANGED"
            );

            return;
        }

        // No content is approved when scanning fails.
        const terminal = job.attempts >= 3;

        const failureUpdate = await db.query(
            `UPDATE media_safety_jobs
             SET status = $3::varchar(20),
                 model_provider = NULL,
                 model_version = NULL,
                 result_summary = '{}'::jsonb,
                 last_error_code = $4,
                 next_attempt_at =
                     NOW() + INTERVAL '15 minutes',
                 completed_at =
                     CASE WHEN $5::boolean
                         THEN NOW()
                         ELSE NULL
                     END,
                 updated_at = NOW(),
                 lease_expires_at = NULL
             WHERE media_id = $1
               AND status = 'processing'
               AND lease_expires_at = $2
               AND lease_expires_at > clock_timestamp()`,
            [
                job.media_id,
                job.lease_expires_at,
                terminal ? "review" : "error",
                code,
                terminal
            ]
        );

        if (failureUpdate.rowCount !== 1) {
            throw new Error("ImageFailureLeaseLost");
        }

        logFailureSafely('api.service',
            "AI SCAN FAILED:",
            terminal
                ? "HELD FOR HUMAN REVIEW"
                : "RETRY LATER"
        );
        throw error;
    }
}

module.exports = { enqueueImage, runOne };
