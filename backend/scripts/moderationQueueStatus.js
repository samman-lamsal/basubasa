"use strict";

require("dotenv").config({ quiet: true });

const pool = require("../db");
const {
    DAILY_LIMIT
} = require("../services/moderationQuota");

async function main() {
    console.log("=== BASUBASA MODERATION HEALTH ===");
    console.log("Checked:", new Date().toISOString());

    const jobs = await pool.query(`
        SELECT
            m.media_type,
            j.status,
            COUNT(*)::int AS total
        FROM media_safety_jobs j
        JOIN media_assets m
          ON m.id = j.media_id
        GROUP BY m.media_type, j.status
        ORDER BY m.media_type, j.status
    `);

    console.log("\n=== JOB INVENTORY ===");
    console.table(jobs.rows);

    const due = await pool.query(`
        SELECT
            m.media_type,
            COUNT(*)::int AS due_jobs,
            COALESCE(
                ROUND(
                    EXTRACT(
                        EPOCH FROM
                        (NOW() - MIN(j.created_at))
                    ) / 60
                ),
                0
            )::int AS oldest_minutes
        FROM media_safety_jobs j
        JOIN media_assets m
          ON m.id = j.media_id
        WHERE (
            (
                j.status = 'queued'
                OR (
                    j.status = 'error'
                    AND j.attempts < 3
                )
            )
            AND j.next_attempt_at <= NOW()
        )
        OR (
            j.status = 'processing'
            AND j.lease_expires_at < NOW()
            AND j.attempts < 3
        )
        GROUP BY m.media_type
        ORDER BY m.media_type
    `);

    console.log("\n=== DUE WORK CANDIDATES ===");
    console.table(due.rows);

    const issues = await pool.query(`
        SELECT
            COUNT(*) FILTER (
                WHERE status = 'processing'
                  AND lease_expires_at < NOW()
            )::int AS expired_leases,
            COUNT(*) FILTER (
                WHERE status = 'error'
                  AND attempts >= 3
            )::int AS exhausted_retries
        FROM media_safety_jobs
    `);

    console.log("\n=== WORKER PROBLEMS ===");
    console.table(issues.rows);

    const usage = await pool.query(`
        SELECT requests_reserved
        FROM media_safety_api_usage
        WHERE usage_day =
            (NOW() AT TIME ZONE 'UTC')::date
    `);

    const used = Number(
        usage.rows[0]?.requests_reserved || 0
    );

    const remaining = Math.max(
        0,
        DAILY_LIMIT - used
    );

    console.log("\n=== DAILY OPENAI REQUEST QUOTA ===");
    console.log("Reserved:", used);
    console.log("Daily limit:", DAILY_LIMIT);
    console.log("Remaining:", remaining);

    const totalDue = due.rows.reduce(
        (sum, row) => sum + row.due_jobs,
        0
    );

    const oldest = Math.max(
        0,
        ...due.rows.map(row => row.oldest_minutes)
    );

    const problems = issues.rows[0];

    console.log("\n=== HEALTH INDICATORS ===");

    if (totalDue > 15) {
        console.log(
            "WARNING: Moderation backlog exceeds 15 jobs"
        );
    } else {
        console.log("Due queue size: within initial threshold");
    }

    if (oldest > 30) {
        console.log(
            "WARNING: Oldest due job exceeds 30 minutes"
        );
    } else {
        console.log("Oldest due job: within initial threshold");
    }

    if (
        problems.expired_leases > 0 ||
        problems.exhausted_retries > 0
    ) {
        console.log(
            "WARNING: Worker jobs require investigation"
        );
    } else {
        console.log("Worker retry/lease checks: clear");
    }

    if (remaining < 20) {
        console.log(
            "WARNING: AI quota nearly exhausted"
        );
    } else {
        console.log("AI quota headroom: available");
    }

    console.log(
        "\nBASUBASA MODERATION HEALTH INSPECTION COMPLETE"
    );
}

main()
    .catch(error => {
        console.error(
            "HEALTH INSPECTION FAILED:",
            error.code || error.message
        );
        process.exitCode = 1;
    })
    .finally(async () => {
        await pool.end();
    });
