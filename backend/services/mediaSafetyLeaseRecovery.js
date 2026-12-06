"use strict";

// A crashed worker must not strand its third (final) expired claim in an
// unclaimable error state. Put exhausted scans into the human-review queue,
// with explicit failure evidence and *without* any approval-capable scan proof.
const MAX_BATCH = 25;

async function recoverExpiredProcessingLeases(db, mediaType, limit = MAX_BATCH) {
    if (!["image", "video"].includes(mediaType)) {
        throw new TypeError("Unsupported media type");
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_BATCH) {
        throw new RangeError("Invalid recovery batch size");
    }
    const result = await db.query(`
        WITH exhausted AS (
            SELECT j.media_id
            FROM media_safety_jobs j
            JOIN media_assets m ON m.id = j.media_id
            WHERE m.media_type = $1::varchar
              AND j.status = 'processing'
              AND j.attempts >= 3
              AND j.lease_expires_at < NOW()
            ORDER BY j.lease_expires_at, j.media_id
            FOR UPDATE OF j SKIP LOCKED
            LIMIT $2::integer
        )
        UPDATE media_safety_jobs j
        SET status = 'review',
            -- This is a failed scan, not an AI clearance or frame review.
            model_provider = NULL,
            model_version = NULL,
            result_summary = '{}'::jsonb,
            last_error_code = 'LeaseExpiredRetriesExhausted',
            completed_at = NOW(),
            lease_expires_at = NULL,
            updated_at = NOW()
        FROM exhausted e
        WHERE j.media_id = e.media_id
          AND j.status = 'processing'
          AND j.attempts >= 3
          AND j.lease_expires_at < NOW()
        RETURNING j.media_id
    `, [mediaType, limit]);
    return result.rowCount;
}

module.exports = { recoverExpiredProcessingLeases };
