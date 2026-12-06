"use strict";

require("dotenv").config({ quiet: true });

const pool = require("../db");

async function checkCandidate(mediaId) {
    const client = await pool.connect();

    try {
        await client.query("BEGIN");
        await client.query(
            "SET LOCAL lock_timeout = '2000ms'"
        );

        // Conflicts with attachments protected by our
        // database media-attachment guards.
        const locked = await client.query(`
            SELECT id
            FROM media_assets
            WHERE id = $1
            FOR UPDATE NOWAIT
        `, [mediaId]);

        if (locked.rowCount !== 1) {
            return "MISSING_MEDIA";
        }

        const result = await client.query(`
            SELECT
                CASE
                    WHEN q.state <> 'candidate'
                        THEN 'STALE_QUEUE_STATE'

                    WHEN q.eligible_at > NOW()
                        THEN 'NOT_DUE'

                    WHEN m.deleted_at IS NOT NULL
                        THEN 'ALREADY_DELETED'

                    WHEN m.status <> 'ready'
                        THEN 'PROTECTED_STATUS'

                    WHEN m.storage_provider
                        NOT IN ('local', 'r2')
                        THEN 'PROTECTED_STORAGE'

                    WHEN EXISTS (
                        SELECT 1 FROM posts p
                        WHERE p.media_id = m.id
                          AND p.deleted_at IS NULL
                          AND (
                              p.expires_at IS NULL
                              OR p.expires_at > NOW()
                          )
                    ) THEN 'PROTECTED_POST'

                    WHEN EXISTS (
                        SELECT 1 FROM reels r
                        WHERE r.deleted_at IS NULL
                          AND (
                              r.video_media_id = m.id
                              OR r.thumbnail_media_id = m.id
                          )
                    ) THEN 'PROTECTED_REEL'

                    WHEN EXISTS (
                    SELECT 1 FROM stories s
                    WHERE s.media_id = m.id
                      AND s.deleted_at IS NULL
                      AND (s.expires_at > NOW() OR EXISTS (
                          SELECT 1 FROM story_highlight_items shi
                          JOIN story_highlights sh ON sh.id = shi.highlight_id
                          WHERE shi.story_id = s.id AND sh.deleted_at IS NULL
                      ))
                ) THEN 'PROTECTED_STORY_OR_HIGHLIGHT'

                    WHEN EXISTS (
                        SELECT 1 FROM normal_profiles np
                        WHERE np.avatar_media_id = m.id
                    ) THEN 'PROTECTED_AVATAR'

                    WHEN EXISTS (
                        SELECT 1
                        FROM media_safety_legacy_local_allowlist l
                        WHERE l.media_id = m.id
                    ) THEN 'PROTECTED_LEGACY'

                    WHEN EXISTS (
                        SELECT 1
                        FROM basubasa_media_cleanup_holds h
                        WHERE h.media_id = m.id
                          AND (
                              h.expires_at IS NULL
                              OR h.expires_at > NOW()
                          )
                    ) THEN 'PROTECTED_HOLD'

                    WHEN EXISTS (
                        SELECT 1 FROM media_safety_jobs j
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
                    ) THEN 'PROTECTED_MODERATION'

                    WHEN activity.last_activity >
                        NOW() - INTERVAL '30 days'
                        THEN 'RETAIN_30_DAYS'

                    ELSE 'READY_FOR_FUTURE_CLEANUP'
                END AS verdict

            FROM media_assets m

            JOIN basubasa_media_cleanup_queue q
              ON q.media_id = m.id

            CROSS JOIN LATERAL (
                SELECT GREATEST(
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
                ) AS last_activity
            ) activity

            WHERE m.id = $1
        `, [mediaId]);

        return result.rows[0]?.verdict
            || "MISSING_QUEUE_RECORD";

    } finally {
        // Release all locks without modifying anything.
        await client.query("ROLLBACK").catch(() => {});
        client.release();
    }
}

async function main() {
    console.log("=== BASUBASA CLEANUP PREFLIGHT ===");

    const candidates = await pool.query(`
        SELECT media_id
        FROM basubasa_media_cleanup_queue
        WHERE state = 'candidate'
          AND eligible_at <= NOW()
        ORDER BY eligible_at, media_id
        LIMIT 20
    `);

    console.log(
        "Queued candidates due for checking:",
        candidates.rowCount
    );

    let ready = 0;
    let protectedCount = 0;
    let deferred = 0;

    for (const row of candidates.rows) {
        try {
            const verdict =
                await checkCandidate(row.media_id);

            console.log(row.media_id, verdict);

            if (verdict === "READY_FOR_FUTURE_CLEANUP") {
                ready++;
            } else {
                protectedCount++;
            }

        } catch (error) {
            if (error.code === "55P03") {
                console.log(
                    row.media_id,
                    "BUSY — DEFERRED"
                );
                deferred++;
                continue;
            }

            throw error;
        }
    }

    console.log("Ready after revalidation:", ready);
    console.log("Protected or ineligible:", protectedCount);
    console.log("Deferred due to locks:", deferred);

    console.log("PHYSICAL DELETION: DISABLED");
    console.log("MEDIA TOMBSTONING: DISABLED");
    console.log("DATABASE CHANGES: NONE");

    console.log(
        "BASUBASA CLEANUP PREFLIGHT: PASSED"
    );
}

main()
    .catch(error => {
        console.error(
            "CLEANUP PREFLIGHT FAILED:",
            error.code || error.message
        );
        process.exitCode = 1;
    })
    .finally(async () => {
        await pool.end();
    });
