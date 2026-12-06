"use strict";

require("dotenv").config({ quiet: true });

const pool = require("../db");

const RETENTION_DAYS = 30;

async function main() {
    console.log("=== BASUBASA MEDIA CLEANUP DRY RUN ===");
    console.log("Retention days:", RETENTION_DAYS);

    const result = await pool.query(`
        WITH candidate_media AS (
            SELECT
                m.id,
                m.storage_provider,
                m.media_type,
                m.status,
                m.public_delivery_status,
                m.size_bytes,
                m.created_at,
                m.public_delivery_approved_at,

                (
                    SELECT MAX(
                        GREATEST(
                            p.created_at,
                            COALESCE(p.deleted_at, p.created_at),
                            COALESCE(p.expires_at, p.created_at)
                        )
                    )
                    FROM posts p
                    WHERE p.media_id = m.id
                ) AS last_post_activity,

                (
                    SELECT MAX(
                        GREATEST(
                            r.created_at,
                            COALESCE(r.deleted_at, r.created_at)
                        )
                    )
                    FROM reels r
                    WHERE r.video_media_id = m.id
                       OR r.thumbnail_media_id = m.id
                ) AS last_reel_activity,

                (
                    SELECT MAX(GREATEST(s.created_at, s.expires_at,
                         COALESCE(s.deleted_at, s.created_at)))
                    FROM stories s WHERE s.media_id = m.id
                ) AS last_story_activity,

                (SELECT MAX(r.created_at) FROM public.media_delivery_reviews r
                 WHERE r.media_id = m.id) AS last_review_activity,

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
                    SELECT 1
                    FROM posts p
                    WHERE p.media_id = m.id
                      AND p.deleted_at IS NULL
                      AND (
                          p.expires_at IS NULL
                          OR p.expires_at > NOW()
                      )
                ) AS live_post,

                EXISTS (
                    SELECT 1
                    FROM reels r
                    WHERE r.deleted_at IS NULL
                      AND (
                          r.video_media_id = m.id
                          OR r.thumbnail_media_id = m.id
                      )
                ) AS live_reel,

                EXISTS (
                    SELECT 1
                    FROM normal_profiles np
                    WHERE np.avatar_media_id = m.id
                ) AS live_avatar,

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
                    SELECT 1 FROM media_safety_legacy_local_allowlist l
                    WHERE l.media_id = m.id
                ) AS legacy_protected,

                EXISTS (
                    SELECT 1 FROM basubasa_media_cleanup_holds h
                    WHERE h.media_id = m.id
                      AND (h.expires_at IS NULL OR h.expires_at > NOW())
                ) AS active_hold

            FROM media_assets m
            WHERE m.deleted_at IS NULL
              AND m.storage_provider IN ('local', 'r2')
        ),
        evaluated AS (
            SELECT *,
                GREATEST(
                    created_at,
                    COALESCE(public_delivery_approved_at, created_at),
                    COALESCE(last_post_activity, created_at),
                    COALESCE(last_reel_activity, created_at),
                    COALESCE(last_story_activity, created_at),
                    COALESCE(last_review_activity, created_at)
                ) AS retention_start
            FROM candidate_media
        )
        SELECT
            id,
            storage_provider,
            media_type,
            ROUND(
                EXTRACT(
                    EPOCH FROM (NOW() - retention_start)
                )::numeric / 86400,
                2
            ) AS days_since_activity,
            ROUND(
                COALESCE(size_bytes, 0)::numeric
                / 1048576,
                3
            ) AS size_mb,
            CASE
                WHEN live_story_or_highlight
                    THEN 'PROTECTED_STORY_OR_HIGHLIGHT'
                WHEN live_post OR live_reel OR live_avatar
                    THEN 'PROTECTED_LIVE'
                WHEN legacy_protected
                    THEN 'PROTECTED_LEGACY'
                WHEN active_hold
                    THEN 'PROTECTED_HOLD'
                WHEN unresolved_moderation
                    THEN 'PROTECTED_MODERATION'
                WHEN status <> 'ready'
                    THEN 'PROTECTED_STATUS'
                WHEN retention_start >
                    NOW() - INTERVAL '30 days'
                    THEN 'RETAIN_30_DAYS'
                ELSE 'CANDIDATE_ONLY'
            END AS cleanup_class
        FROM evaluated
        ORDER BY
            storage_provider,
            media_type,
            days_since_activity DESC
    `);

    console.log("\n=== MEDIA RETENTION CLASSIFICATION ===");
    console.table(result.rows);

    const counts = {};

    for (const row of result.rows) {
        counts[row.cleanup_class] =
            (counts[row.cleanup_class] || 0) + 1;
    }

    console.log("\n=== CLASSIFICATION SUMMARY ===");
    console.table(
        Object.entries(counts).map(([status, total]) => ({
            status,
            total
        }))
    );

    const candidates = result.rows.filter(
        row => row.cleanup_class === "CANDIDATE_ONLY"
    );

    const candidateMb = candidates.reduce(
        (sum, row) => sum + Number(row.size_mb),
        0
    );

    console.log("\nPotential cleanup candidates:", candidates.length);
    console.log(
        "Potential storage recovery:",
        candidateMb.toFixed(3),
        "MiB"
    );

    console.log("\nDRY RUN ONLY — NO FILES DELETED");
    console.log("NO DATABASE RECORDS MODIFIED");
    console.log(
        "BASUBASA MEDIA RETENTION DRY RUN: PASSED"
    );
}

main()
    .catch(error => {
        console.error(
            "RETENTION DRY RUN FAILED:",
            error.code || error.message
        );
        process.exitCode = 1;
    })
    .finally(async () => {
        await pool.end();
    });
