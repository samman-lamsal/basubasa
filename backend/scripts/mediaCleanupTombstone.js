"use strict";

require("dotenv").config({ quiet: true });

const pool = require("../db");
const mediaWriterCoordination = require("../services/mediaWriterCoordination");
const {
    validateCleanupTarget
} = require("../services/mediaCleanupStorage");

const execute = process.argv.includes("--execute");

async function processCandidate(id) {
    const client = await pool.connect();
    let transactionStarted = false;
    let commitAttempted = false;
    let originalError;

    try {
        await client.query("BEGIN");
        transactionStarted = true;

        await client.query(
            "SET LOCAL lock_timeout = '1500ms'"
        );

        const checkOwner = await mediaWriterCoordination(client, id);
        const mediaResult = await client.query(`
            SELECT *
            FROM media_assets
            WHERE id = $1
            FOR UPDATE NOWAIT
        `, [id]);

        if (mediaResult.rowCount !== 1) {
            return "MISSING_MEDIA";
        }

        const media = mediaResult.rows[0];
        checkOwner(media);

        const queueResult = await client.query(`
            SELECT state,
                   eligible_at <= NOW() AS due
            FROM basubasa_media_cleanup_queue
            WHERE media_id = $1
            FOR UPDATE NOWAIT
        `, [id]);

        if (
            queueResult.rowCount !== 1 ||
            queueResult.rows[0].state !== "candidate" ||
            !queueResult.rows[0].due
        ) {
            return "NOT_ELIGIBLE_QUEUE";
        }

        if (
            media.deleted_at !== null ||
            media.status !== "ready"
        ) {
            return "PROTECTED_MEDIA_STATUS";
        }

        const target = validateCleanupTarget(media);

        const checks = await client.query(`
            SELECT
                GREATEST(
                    m.created_at,
                    COALESCE(
                        m.public_delivery_approved_at,
                        m.created_at
                    ),
                    COALESCE((
                        SELECT MAX(GREATEST(
                            p.created_at,
                            COALESCE(p.deleted_at, p.created_at),
                            COALESCE(p.expires_at, p.created_at)
                        ))
                        FROM posts p
                        WHERE p.media_id = m.id
                    ), m.created_at),
                    COALESCE((
                        SELECT MAX(GREATEST(
                            r.created_at,
                            COALESCE(r.deleted_at, r.created_at)
                        ))
                        FROM reels r
                        WHERE r.video_media_id = m.id
                           OR r.thumbnail_media_id = m.id
                    ), m.created_at),
                    COALESCE((
                        SELECT MAX(GREATEST(
                            s.created_at,
                            s.expires_at,
                            COALESCE(s.deleted_at, s.created_at)
                        ))
                        FROM stories s
                        WHERE s.media_id = m.id
                    ), m.created_at),
                    COALESCE((SELECT MAX(r.created_at) FROM public.media_delivery_reviews r
                      WHERE r.media_id = m.id),m.created_at)
                ) <= NOW() - INTERVAL '30 days'
                    AS old_enough,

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
                    SELECT 1 FROM normal_profiles np
                    WHERE np.avatar_media_id = m.id
                ) AS live_avatar,

                EXISTS (
                    SELECT 1
                    FROM media_safety_legacy_local_allowlist l
                    WHERE l.media_id = m.id
                ) AS legacy_protected,

                EXISTS (
                    SELECT 1
                    FROM media_safety_jobs j
                    WHERE j.media_id = m.id
                      AND j.status IN (
                          'queued',
                          'processing',
                          'error',
                          'review'
                      )
                    AND NOT (
                        j.status = 'review'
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
                ) AS retained,

                (
                    SELECT COUNT(*)::int
                    FROM media_assets other
                    WHERE other.storage_provider =
                          m.storage_provider
                      AND other.object_key = m.object_key
                ) AS object_references

            FROM media_assets m
            WHERE m.id = $1
        `, [id]);

        const c = checks.rows[0];

        if (
            !c.old_enough ||
            c.live_post ||
            c.live_reel ||
            c.live_story_or_highlight ||
            c.live_avatar ||
            c.legacy_protected ||
            c.unresolved_moderation ||
            c.retained ||
            c.object_references !== 1
        ) {
            return "PROTECTED_OR_NOT_OLD_ENOUGH";
        }

        if (!execute) {
            return "DRY_RUN_ELIGIBLE";
        }

        // Both gates must be explicitly enabled.
        if (
            process.env
                .BASUBASA_MEDIA_CLEANUP_TOMBSTONE_ENABLED
                !== "1"
        ) {
            throw new Error("TombstoneKillSwitchOff");
        }

        const updated = await client.query(`
            UPDATE media_assets
            SET deleted_at = NOW()
            WHERE id = $1
              AND deleted_at IS NULL
            RETURNING id
        `, [id]);

        if (updated.rowCount !== 1) {
            throw new Error("TombstoneConflict");
        }

        const queued = await client.query(`
            UPDATE basubasa_media_cleanup_queue
            SET state = 'tombstoned',
                last_checked_at = NOW(),
                storage_provider_snapshot = $2,
                object_key_snapshot = $3,
                media_type_snapshot = $4,
                mime_type_snapshot = $5,
                size_bytes_snapshot = $6
            WHERE media_id = $1
              AND state = 'candidate'
            RETURNING media_id
        `, [
            id,
            target.provider,
            target.key,
            media.media_type,
            media.mime_type,
            target.sizeBytes
        ]);

        if (queued.rowCount !== 1) {
            throw new Error("QueueTransitionConflict");
        }

        commitAttempted = true;
        await client.query("COMMIT");
        transactionStarted = false;
        commitAttempted = false;

        return "TOMBSTONED";
    } catch (error) {
        originalError = error;
        throw error;
    } finally {
        let rollbackFailure;
        if (transactionStarted) {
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
    console.log("=== BASUBASA CLEANUP EXECUTOR ===");
    console.log(
        "Mode:",
        execute ? "EXECUTE REQUESTED" : "SAFE DRY RUN"
    );

    // Fail immediately if execution is requested
    // without its separate environmental kill switch.
    if (
        execute &&
        process.env.BASUBASA_MEDIA_CLEANUP_TOMBSTONE_ENABLED
            !== "1"
    ) {
        throw new Error("TombstoningDisabled");
    }

    const pending = await pool.query(`
        SELECT media_id
        FROM basubasa_media_cleanup_queue
        WHERE state = 'candidate'
          AND eligible_at <= NOW()
        ORDER BY eligible_at, media_id
        LIMIT 5
    `);

    console.log("Candidates found:", pending.rowCount);

    for (const row of pending.rows) {
        try {
            const result =
                await processCandidate(row.media_id);

            console.log(row.media_id, result);
        } catch (error) {
            if (error.code === "55P03") {
                console.log(
                    row.media_id,
                    "BUSY — DEFERRED"
                );
                continue;
            }

            throw error;
        }
    }

    console.log("PHYSICAL DELETION: NOT IMPLEMENTED");

    if (!execute) {
        console.log("DATABASE CHANGES: NONE");
    }

    console.log(
        "BASUBASA CLEANUP TOMBSTONE EXECUTOR: PASSED"
    );
}

module.exports = { processCandidate };
if (require.main === module) main()
    .catch(error => {
        console.error(
            "CLEANUP EXECUTOR FAILED:",
            error.code || error.message
        );
        process.exitCode = 1;
    })
    .finally(async () => {
        await pool.end();
    });
