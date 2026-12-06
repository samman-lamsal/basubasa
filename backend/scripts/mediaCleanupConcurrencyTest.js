"use strict";

require("dotenv").config({ quiet: true });

const assert = require("node:assert/strict");
const pool = require("../db");

const MEDIA_ID =
    "7f055bae-e8d9-4924-aa98-b28a00388fa9";

async function main() {
    console.log("=== BASUBASA CLEANUP CONCURRENCY TEST ===");

    // Use the previously deleted integration-test post only.
    const found = await pool.query(`
        SELECT p.id
        FROM public.posts p
        JOIN public.media_assets m
          ON m.id = p.media_id
        WHERE p.media_id = $1
          AND p.deleted_at IS NOT NULL
          AND m.deleted_at IS NULL
          AND m.storage_provider = 'r2'
        LIMIT 1
    `, [MEDIA_ID]);

    assert.equal(found.rowCount, 1,
        "Deleted test post not found");

    const postId = found.rows[0].id;

    const cleanup = await pool.connect();
    let attachment;

    try {
        attachment = await pool.connect();

        // Connection A acts as the cleanup worker.
        await cleanup.query("BEGIN");
        await cleanup.query(
            "SET LOCAL lock_timeout = '2s'"
        );

        const locked = await cleanup.query(`
            SELECT id
            FROM public.media_assets
            WHERE id = $1
            FOR UPDATE NOWAIT
        `, [MEDIA_ID]);

        assert.equal(locked.rowCount, 1);

        console.log("CLEANUP ROW LOCK: ACQUIRED");

        // Connection B acts as a request restoring a post.
        await attachment.query("BEGIN");
        await attachment.query(
            "SET LOCAL lock_timeout = '800ms'"
        );

        let blocked = false;

        try {
            await attachment.query(`
                UPDATE public.posts
                SET deleted_at = NULL
                WHERE id = $1
                  AND deleted_at IS NOT NULL
            `, [postId]);
        } catch (error) {
            if (error.code === "55P03") {
                blocked = true;
            } else {
                throw error;
            }
        }

        assert.equal(
            blocked,
            true,
            "Concurrent attachment was not blocked"
        );

        console.log("CONCURRENT RESTORATION: BLOCKED");

    } finally {
        // Release both transactions without committing.
        if (attachment) {
            await attachment.query("ROLLBACK")
                .catch(() => {});
            attachment.release();
        }

        await cleanup.query("ROLLBACK")
            .catch(() => {});
        cleanup.release();
    }

    const verified = await pool.query(`
        SELECT
            p.deleted_at IS NOT NULL AS post_still_deleted,
            m.deleted_at IS NULL AS media_unchanged
        FROM public.posts p
        JOIN public.media_assets m
          ON m.id = p.media_id
        WHERE p.id = $1
    `, [postId]);

    assert.equal(
        verified.rows[0]?.post_still_deleted,
        true
    );
    assert.equal(
        verified.rows[0]?.media_unchanged,
        true
    );

    console.log("BOTH TRANSACTIONS: ROLLED BACK");
    console.log("ORIGINAL POST: STILL DELETED");
    console.log("ORIGINAL MEDIA: UNCHANGED");
    console.log(
        "BASUBASA CLEANUP CONCURRENCY TEST: PASSED"
    );
}

main()
    .catch(error => {
        console.error(
            "CONCURRENCY TEST FAILED:",
            error.code || error.message
        );
        process.exitCode = 1;
    })
    .finally(async () => {
        await pool.end();
    });
