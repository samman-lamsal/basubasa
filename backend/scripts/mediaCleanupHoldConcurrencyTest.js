"use strict";

const assert = require("node:assert/strict");
const { Client } = require("pg");

const MEDIA_ID =
    "7f055bae-e8d9-4924-aa98-b28a00388fa9";

const db = {
    host: "/var/run/postgresql",
    user: "postgres",
    database: "socialapp_db",
    connectionTimeoutMillis: 5000
};

async function main() {
    console.log("=== RETENTION HOLD CONCURRENCY TEST ===");

    const cleanup = new Client(db);
    const hold = new Client(db);

    await cleanup.connect();
    await hold.connect();

    try {
        const check = await cleanup.query(`
            SELECT
                m.deleted_at,
                EXISTS (
                    SELECT 1
                    FROM basubasa_media_cleanup_holds h
                    WHERE h.media_id = m.id
                ) AS has_hold
            FROM media_assets m
            WHERE m.id = $1
        `, [MEDIA_ID]);

        assert.equal(check.rowCount, 1);
        assert.equal(check.rows[0].deleted_at, null);
        assert.equal(check.rows[0].has_hold, false);

        // TEST 1: Cleanup locks first.
        await cleanup.query("BEGIN");
        await hold.query("BEGIN");
        await hold.query(
            "SET LOCAL lock_timeout = '800ms'"
        );

        await cleanup.query(`
            SELECT id FROM media_assets
            WHERE id = $1
            FOR UPDATE NOWAIT
        `, [MEDIA_ID]);

        await assert.rejects(
            hold.query(`
                INSERT INTO basubasa_media_cleanup_holds
                    (media_id, reason)
                VALUES ($1, 'Temporary concurrency test')
            `, [MEDIA_ID]),
            error => error.code === "55P03"
        );

        console.log(
            "CLEANUP LOCK BLOCKS NEW HOLD: PASSED"
        );

        await hold.query("ROLLBACK");
        await cleanup.query("ROLLBACK");

        // TEST 2: Retention hold locks first.
        await hold.query("BEGIN");

        await hold.query(`
            INSERT INTO basubasa_media_cleanup_holds
                (media_id, reason)
            VALUES ($1, 'Temporary concurrency test')
        `, [MEDIA_ID]);

        const visible = await hold.query(`
            SELECT EXISTS (
                SELECT 1
                FROM basubasa_media_cleanup_holds
                WHERE media_id = $1
            ) AS protected
        `, [MEDIA_ID]);

        assert.equal(visible.rows[0].protected, true);

        await cleanup.query("BEGIN");

        await assert.rejects(
            cleanup.query(`
                SELECT id
                FROM media_assets
                WHERE id = $1
                FOR UPDATE NOWAIT
            `, [MEDIA_ID]),
            error => error.code === "55P03"
        );

        console.log(
            "NEW HOLD BLOCKS CLEANUP LOCK: PASSED"
        );

        await cleanup.query("ROLLBACK");
        await hold.query("ROLLBACK");

        // Verify both transactions left no changes.
        const final = await cleanup.query(`
            SELECT
                m.deleted_at IS NULL AS media_unchanged,
                NOT EXISTS (
                    SELECT 1
                    FROM basubasa_media_cleanup_holds h
                    WHERE h.media_id = m.id
                ) AS hold_unchanged
            FROM media_assets m
            WHERE m.id = $1
        `, [MEDIA_ID]);

        assert.equal(
            final.rows[0]?.media_unchanged,
            true
        );

        assert.equal(
            final.rows[0]?.hold_unchanged,
            true
        );

        console.log("MEDIA RECORD: UNCHANGED");
        console.log("RETENTION HOLDS: UNCHANGED");
        console.log("PHYSICAL DELETION: DISABLED");

        console.log(
            "BASUBASA RETENTION HOLD CONCURRENCY: PASSED"
        );

    } finally {
        await cleanup.query("ROLLBACK").catch(() => {});
        await hold.query("ROLLBACK").catch(() => {});
        await cleanup.end();
        await hold.end();
    }
}

main().catch(error => {
    console.error(
        "CONCURRENCY TEST FAILED:",
        error.code || error.message
    );
    process.exitCode = 1;
});
