"use strict";

require("dotenv").config({ quiet: true });

const pool = require("../db");

const RETENTION_DAYS = 30;

async function main() {
    console.log("=== BASUBASA CLEANUP QUEUE PLANNER ===");

    const eligible = await pool.query(`
        WITH examined AS (
            SELECT
                m.id,
                m.storage_provider,
                m.media_type,
                GREATEST(
                    m.created_at,

                    COALESCE(
                        m.public_delivery_approved_at,
                        m.created_at
                    ),

                    COALESCE((
                        SELECT MAX(
                            GREATEST(
                                p.created_at,
                                COALESCE(p.deleted_at, p.created_at),
                                COALESCE(p.expires_at, p.created_at)
                            )
                        )
                        FROM posts p
                        WHERE p.media_id = m.id
                    ), m.created_at),

                    COALESCE((
                        SELECT MAX(
                            GREATEST(
                                r.created_at,
                                COALESCE(r.deleted_at, r.created_at)
                            )
                        )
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

            FROM media_assets m
            WHERE m.deleted_at IS NULL
              AND m.status = 'ready'
              AND m.storage_provider IN ('local', 'r2')

              AND NOT EXISTS (
                  SELECT 1 FROM posts p
                  WHERE p.media_id = m.id
                    AND p.deleted_at IS NULL
                    AND (
                        p.expires_at IS NULL
                        OR p.expires_at > NOW()
                    )
              )

              AND NOT EXISTS (
                  SELECT 1 FROM reels r
                  WHERE r.deleted_at IS NULL
                    AND (
                        r.video_media_id = m.id
                        OR r.thumbnail_media_id = m.id
                    )
              )

              AND NOT EXISTS (
                  SELECT 1 FROM stories s
                  WHERE s.media_id = m.id
                    AND s.deleted_at IS NULL
                    AND (s.expires_at > NOW() OR EXISTS (
                        SELECT 1 FROM story_highlight_items shi
                        JOIN story_highlights sh ON sh.id = shi.highlight_id
                        WHERE shi.story_id = s.id AND sh.deleted_at IS NULL
                    ))
              )

              AND NOT EXISTS (
                  SELECT 1 FROM normal_profiles np
                  WHERE np.avatar_media_id = m.id
              )

              AND NOT EXISTS (
                  SELECT 1
                  FROM media_safety_legacy_local_allowlist l
                  WHERE l.media_id = m.id
              )

              AND NOT EXISTS (
                  SELECT 1 FROM media_safety_jobs j
                  WHERE j.media_id = m.id
                    AND j.status IN (
                        'queued', 'processing',
                        'error', 'review'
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
              )

              AND NOT EXISTS (
                  SELECT 1
                  FROM basubasa_media_cleanup_holds h
                  WHERE h.media_id = m.id
                    AND (
                        h.expires_at IS NULL
                        OR h.expires_at > NOW()
                    )
              )
        )
        SELECT
            id,
            storage_provider,
            media_type,
            last_activity + INTERVAL '30 days'
                AS eligible_at
        FROM examined
        WHERE last_activity <=
              NOW() - INTERVAL '30 days'
        ORDER BY last_activity
        LIMIT 100
    `);

    console.log("Retention:", RETENTION_DAYS, "days");
    console.log("Eligible candidates:", eligible.rowCount);
    console.table(eligible.rows);

    // Only write advisory candidate rows. No tombstones,
    // object deletion or public-status changes exist here.
    if (process.argv.includes("--enqueue")) {
        for (const row of eligible.rows) {
            await pool.query(`
                INSERT INTO basubasa_media_cleanup_queue
                    (media_id, eligible_at)
                VALUES ($1, $2)
                ON CONFLICT (media_id)
                DO UPDATE SET
                    eligible_at = EXCLUDED.eligible_at,
                    last_checked_at = NOW()
                WHERE
                    basubasa_media_cleanup_queue.state =
                        'candidate'
            `, [row.id, row.eligible_at]);
        }

        console.log("CANDIDATE QUEUE UPDATED");
    } else {
        console.log("DRY RUN: QUEUE NOT MODIFIED");
    }

    const summary = await pool.query(`
        SELECT state, COUNT(*)::int AS total
        FROM basubasa_media_cleanup_queue
        GROUP BY state
        ORDER BY state
    `);

    console.log("Current queue:");
    console.table(summary.rows);

    console.log("PHYSICAL FILE DELETION: DISABLED");
    console.log("MEDIA TOMBSTONING: DISABLED");
    console.log("PUBLICATION STATUS: UNCHANGED");

    console.log(
        "BASUBASA CLEANUP QUEUE PLANNER: PASSED"
    );
}

main()
    .catch(error => {
        console.error(
            "CLEANUP QUEUE PLANNER FAILED:",
            error.code || error.message
        );
        process.exitCode = 1;
    })
    .finally(async () => {
        await pool.end();
    });
