"use strict";

require("dotenv").config({ quiet: true });

const assert = require("node:assert/strict");
const pool = require("../db");
const mediaWriterCoordination = require("../services/mediaWriterCoordination");
const identityReadiness = require("../services/identitySchemaReadiness");

const {
    validateCleanupTarget
} = require("../services/mediaCleanupStorage");

const {
    removeStoredObject
} = require("../services/mediaCleanupObjectRemover");

const execute = process.argv.includes("--execute");

async function processOne(id, options = {}) {
    const isExecute = typeof options?.execute === "boolean" ? options.execute : execute;
    const client = await pool.connect();
    let inTransaction = false;
    let commitAttempted = false;
    let originalError;

    try {
        await client.query("BEGIN");
        inTransaction = true;

        await client.query(
            "SET LOCAL lock_timeout = '1500ms'"
        );

        const checkOwner = await mediaWriterCoordination(client, id);
        const m = await client.query(`
            SELECT *
            FROM media_assets
            WHERE id = $1
            FOR UPDATE NOWAIT
        `, [id]);

        if (m.rowCount !== 1) {
            return "MISSING_MEDIA";
        }

        checkOwner(m.rows[0]);
        const q = await client.query(`
            SELECT *
            FROM basubasa_media_cleanup_queue
            WHERE media_id = $1
            FOR UPDATE NOWAIT
        `, [id]);

        if (q.rowCount !== 1) {
            return "MISSING_QUEUE";
        }

        const media = m.rows[0];
        const job = q.rows[0];

        if (
            !["tombstoned", "retry"].includes(job.state) ||
            media.deleted_at === null
        ) {
            return "NOT_TOMBSTONED";
        }

        if (
            job.next_retry_at &&
            new Date(job.next_retry_at) > new Date()
        ) {
            return "RETRY_NOT_DUE";
        }

        const target = validateCleanupTarget(media);

        assert.equal(
            job.storage_provider_snapshot,
            target.provider
        );

        assert.equal(
            job.object_key_snapshot,
            target.key
        );

        assert.equal(
            job.media_type_snapshot,
            media.media_type
        );

        assert.equal(
            job.mime_type_snapshot,
            media.mime_type
        );

        assert.equal(
            Number(job.size_bytes_snapshot),
            target.sizeBytes
        );

        const safe = await client.query(`
            SELECT
                (
                    SELECT COUNT(*)::int
                    FROM media_assets x
                    WHERE x.storage_provider =
                          m.storage_provider
                      AND x.object_key = m.object_key
                ) AS object_owners,

                EXISTS (
                    SELECT 1 FROM posts p
                    WHERE p.media_id = m.id
                      AND p.deleted_at IS NULL
                      AND (
                          p.expires_at IS NULL
                          OR p.expires_at > NOW()
                      )
                ) AS live_post,

                EXISTS (
                    SELECT 1 FROM reels r
                    WHERE r.deleted_at IS NULL
                      AND (
                          r.video_media_id = m.id
                          OR r.thumbnail_media_id = m.id
                      )
                ) AS live_reel,

                EXISTS (
                    SELECT 1 FROM stories s
                    WHERE s.media_id = m.id
                      AND s.deleted_at IS NULL
                      AND (s.expires_at > NOW() OR EXISTS (
                          SELECT 1 FROM story_highlight_items shi
                          JOIN story_highlights sh ON sh.id = shi.highlight_id
                          WHERE shi.story_id = s.id AND sh.deleted_at IS NULL
                      ))
                ) AS live_story_or_highlight,

                EXISTS (
                    SELECT 1 FROM stories s
                    WHERE s.media_id = m.id
                      AND GREATEST(s.created_at, s.expires_at,
                            COALESCE(s.deleted_at, s.created_at))
                          > NOW() - INTERVAL '30 days'
                ) AS recent_story,

                EXISTS (
                    SELECT 1 FROM public.media_delivery_reviews r
                    WHERE r.media_id = m.id
                      AND r.created_at > NOW() - INTERVAL '30 days'
                ) AS recent_human_review,

                EXISTS (
                    SELECT 1 FROM normal_profiles n
                    WHERE n.avatar_media_id = m.id
                ) AS live_avatar,

                EXISTS (
                    SELECT 1
                    FROM media_safety_legacy_local_allowlist l
                    WHERE l.media_id = m.id
                ) AS legacy_protected,

                EXISTS (
                    SELECT 1 FROM media_safety_jobs s
                    WHERE s.media_id = m.id
                      AND s.status IN (
                          'queued',
                          'processing',
                          'error',
                          'review'
                      )
                    AND NOT (
                        s.status = 'review'
                        AND m.purpose = 'story'
                        AND m.media_type = 'video'
                        AND m.public_delivery_status IN ('approved', 'rejected', 'revoked')
                        AND (
                            SELECT r.decision FROM public.media_delivery_reviews r
                            WHERE r.media_id = m.id
                            ORDER BY r.created_at DESC, r.id DESC LIMIT 1
                        ) = CASE m.public_delivery_status
                              WHEN 'approved' THEN 'approve'
                              WHEN 'rejected' THEN 'reject'
                              WHEN 'revoked' THEN 'revoke'
                            END
                    )
                ) AS unresolved_moderation,

                EXISTS (
                    SELECT 1
                    FROM basubasa_media_cleanup_holds h
                    WHERE h.media_id = m.id
                      AND (
                          h.expires_at IS NULL
                          OR h.expires_at > NOW()
                      )
                ) AS active_hold,

                -- Queue-state triggers run on transitions only. A rights case
                -- or Story report appearing later must still stop object I/O.
                -- Treat all case states as retained until explicit, separately
                -- reviewed retention/release policies are implemented.
                EXISTS (
                    SELECT 1
                    FROM public.basubasa_copyright_cases c
                    WHERE c.media_id = m.id
                       OR c.secondary_media_id = m.id
                ) AS copyright_evidence,

                EXISTS (
                    SELECT 1
                    FROM public.basubasa_reel_audio_cases c
                    WHERE c.source_video_media_id = m.id
                       OR c.muted_video_media_id = m.id
                ) AS audio_evidence,

                EXISTS (
                    SELECT 1
                    FROM public.basubasa_story_reports r
                    WHERE r.media_id = m.id
                       OR EXISTS (
                           SELECT 1 FROM public.stories s
                           WHERE s.id = r.story_id AND s.media_id = m.id
                       )
                ) AS story_report_evidence

            FROM media_assets m
            WHERE m.id = $1
        `, [id]);

        const check = safe.rows[0];

        if (
            !check ||
            check.object_owners !== 1 ||
            check.live_post ||
            check.live_reel ||
            check.live_story_or_highlight ||
            check.recent_story ||
            check.recent_human_review ||
            check.live_avatar ||
            check.legacy_protected ||
            check.unresolved_moderation ||
            check.active_hold ||
            check.copyright_evidence ||
            check.audio_evidence ||
            check.story_report_evidence
        ) {
            return "PROTECTED";
        }

        if (!isExecute) {
            return "SAFE_DRY_RUN";
        }

        // Never hold an activated account-wide lock across filesystem/R2 I/O.
        // Releasing it before deletion is unsafe without a durable deletion lease
        // honored by attachments/holds/reviews. Defer until that boundary is reviewed.
        if (identityReadiness.IDENTITY_SCHEMA_READY === true ||
            identityReadiness.IDENTITY_WRITERS_READY === true) {
            return "DEFERRED_PHYSICAL_DELETE_TRANSACTION_BOUNDARY";
        }

        let outcome;

        try {
            outcome = await removeStoredObject(media, options);
        } catch (error) {
            // The legacy remover is source-fenced until a durable deletion
            // protocol is accepted. Do NOT commit a retry transition or
            // increment attempts for a release-level deferral.
            if (error.code === "MEDIA_LEASE_PROTOCOL_UNACCEPTED") {
                return "DEFERRED_PHYSICAL_DELETE_LEASE_REQUIRED";
            }
            const code = String(
                error.code || error.name || "StorageError"
            ).replace(/[^a-zA-Z0-9_-]/g, "")
             .slice(0, 80);

            const isUncertain = [
                "R2_OBJECT_SIZE_MISMATCH",
                "R2_OBJECT_ETAG_MISMATCH",
                "R2_OBJECT_STILL_PRESENT",
                "UNCERTAIN_STORAGE_OUTCOME",
                "MEDIA_PRESERVATION_NOT_GUARANTEED",
                "STORAGE_KEY_REASSIGNMENT_DETECTED"
            ].includes(error.code) || error.lease?.state === "uncertain" || options?.lease?.state === "uncertain";

            if (isUncertain) {
                // FAIL-CLOSED: Unresolved or uncertain deletion states prevent unsafe retries.
                await client.query(`
                    UPDATE basubasa_media_cleanup_queue
                    SET state = 'uncertain',
                        attempt_count = attempt_count + 1,
                        last_attempt_at = NOW(),
                        next_retry_at = NULL,
                        last_error = $2,
                        last_checked_at = NOW()
                    WHERE media_id = $1
                `, [id, code]);

                commitAttempted = true;
                await client.query("COMMIT");
                inTransaction = false;
                commitAttempted = false;

                return "HALTED_UNCERTAIN_OUTCOME";
            }

            const attempts = Number(job.attempt_count) + 1;
            const retryMinutes = Math.min(
                1440,
                5 * Math.pow(2, Math.min(attempts, 8))
            );

            await client.query(`
                UPDATE basubasa_media_cleanup_queue
                SET state = 'retry',
                    attempt_count = attempt_count + 1,
                    last_attempt_at = NOW(),
                    next_retry_at =
                        NOW() + ($2 * INTERVAL '1 minute'),
                    last_error = $3,
                    last_checked_at = NOW()
                WHERE media_id = $1
            `, [id, retryMinutes, code]);

            commitAttempted = true;
            await client.query("COMMIT");
            inTransaction = false;
            commitAttempted = false;

            return "RETRY_SCHEDULED";
        }

        const completed = await client.query(`
            UPDATE basubasa_media_cleanup_queue
            SET state = 'complete',
                attempt_count = attempt_count + 1,
                last_attempt_at = NOW(),
                next_retry_at = NULL,
                last_error = NULL,
                completed_at = NOW(),
                last_checked_at = NOW()
            WHERE media_id = $1
              AND state IN ('tombstoned', 'retry')
            RETURNING media_id
        `, [id]);

        assert.equal(completed.rowCount, 1);

        commitAttempted = true;
        await client.query("COMMIT");
        inTransaction = false;
        commitAttempted = false;

        return "COMPLETE_" + outcome;

    } catch (error) {
        originalError = error;
        throw error;
    } finally {
        let rollbackFailure;
        if (inTransaction) {
            try {
                await client.query("ROLLBACK");
            } catch (error) {
                // An uncertain PostgreSQL transaction must never return to the pool.
                rollbackFailure = error;
            }
        }
        // Failed COMMIT can leave transaction outcome unknown even if ROLLBACK
        // later appears successful. Never put the client back in the pool.
        client.release(rollbackFailure || (commitAttempted ? originalError : undefined));
        // Do not shadow an original SQL/storage error with ROLLBACK failure.
        if (rollbackFailure && !originalError) {
            const failure = new Error("Cleanup transaction rollback failed", {cause:rollbackFailure});
            failure.code = "CLEANUP_ROLLBACK_FAILED";
            throw failure;
        }
    }
}

async function main() {
    console.log(
        "=== BASUBASA MEDIA DELETION WORKER ==="
    );

    if (
        execute &&
        process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE
        !== "1"
    ) {
        throw new Error("PhysicalDeletionDisabled");
    }

    console.log(
        "Mode:",
        execute ? "EXECUTE" : "SAFE DRY RUN"
    );

    const due = await pool.query(`
        SELECT media_id
        FROM basubasa_media_cleanup_queue
        WHERE state IN ('tombstoned', 'retry')
          AND (
              next_retry_at IS NULL
              OR next_retry_at <= NOW()
          )
        ORDER BY eligible_at, media_id
        LIMIT 3
    `);

    console.log("Jobs due:", due.rowCount);

    for (const row of due.rows) {
        try {
            console.log(
                row.media_id,
                await processOne(row.media_id)
            );
        } catch (error) {
            if (error.code === "55P03") {
                console.log(
                    row.media_id,
                    "LOCKED — DEFERRED"
                );
                continue;
            }

            throw error;
        }
    }

    console.log(
        "PHYSICAL DELETION:",
        execute ? "DEFERRED_LEASE_REQUIRED" : "DISABLED"
    );

    if (!execute) {
        console.log("DATABASE CHANGES: NONE");
    }

    console.log(
        "BASUBASA MEDIA DELETION WORKER: PASSED"
    );
}

module.exports = { processOne };
if (require.main === module) main()
    .catch(error => {
        console.error(
            "MEDIA DELETION WORKER FAILED:",
            error.code || error.message
        );
        process.exitCode = 1;
    })
    .finally(async () => {
        await pool.end();
    });
