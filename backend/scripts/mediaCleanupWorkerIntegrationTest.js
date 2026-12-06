"use strict";

const assert = require("node:assert/strict");
const { Client } = require("pg");

const ID = "7f055bae-e8d9-4924-aa98-b28a00388fa9";

// Load the existing executor's execution path, but prevent
// its CLI main() from running and inject fake object removal.
assert.equal(process.argv.includes("--execute"), false);
process.argv.push("--execute");

const { processOne } =
    require("./mediaCleanupDeleteWorker");

process.argv.pop();

assert.notEqual(
    process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE,
    "1",
    "Production physical deletion is enabled"
);

const db = new Client({
    host: "/var/run/postgresql",
    user: "postgres",
    database: "socialapp_db",
    connectionTimeoutMillis: 5000
});

async function main() {
    console.log("=== CLEANUP WORKER INTEGRATION ===");

    await db.connect();

    let inOuterTransaction = false;

    try {
        await db.query("BEGIN");
        inOuterTransaction = true;

        await db.query(
            "SET LOCAL statement_timeout = '8s'"
        );

        const result = await db.query(`
            SELECT m.*,
                   EXISTS (
                       SELECT 1 FROM posts p
                       WHERE p.media_id = m.id
                         AND p.deleted_at IS NOT NULL
                   ) AS previously_deleted_post,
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
                       SELECT 1
                       FROM media_safety_jobs j
                       WHERE j.media_id = m.id
                         AND j.status IN (
                             'queued',
                             'processing',
                             'error',
                             'review'
                         )
                   ) AS unresolved_moderation
            FROM media_assets m
            WHERE m.id = $1
            FOR UPDATE OF m
        `, [ID]);

        assert.equal(result.rowCount, 1);

        const media = result.rows[0];

        assert.equal(media.storage_provider, "r2");
        assert.equal(media.status, "ready");
        assert.equal(media.deleted_at, null);
        assert.equal(media.previously_deleted_post, true);
        assert.equal(media.live_post, false);
        assert.equal(media.unresolved_moderation, false);

        const existing = await db.query(`
            SELECT COUNT(*)::int AS count
            FROM basubasa_media_cleanup_queue
            WHERE media_id = $1
        `, [ID]);

        assert.equal(existing.rows[0].count, 0);

        console.log("ISOLATED TEST MEDIA: VERIFIED");

        // Prepare a simulated tombstone within the outer
        // transaction. Never commit it to production.
        await db.query(`
            INSERT INTO basubasa_media_cleanup_queue
                (media_id, eligible_at)
            VALUES ($1, NOW() - INTERVAL '1 minute')
        `, [ID]);

        await db.query(`
            UPDATE media_assets
            SET deleted_at = NOW()
            WHERE id = $1
        `, [ID]);

        await db.query(`
            UPDATE basubasa_media_cleanup_queue
            SET state = 'tombstoned',
                storage_provider_snapshot = $2,
                object_key_snapshot = $3,
                media_type_snapshot = $4,
                mime_type_snapshot = $5,
                size_bytes_snapshot = $6
            WHERE media_id = $1
        `, [
            ID,
            media.storage_provider,
            media.object_key,
            media.media_type,
            media.mime_type,
            media.size_bytes
        ]);

        // The production worker normally uses its own
        // BEGIN/COMMIT. Here, those operations become
        // savepoints inside our mandatory outer rollback.
        const adapter = {
            async query(sql, params) {
                const command =
                    typeof sql === "string" ? sql.trim() : "";

                if (command === "BEGIN") {
                    return db.query(
                        "SAVEPOINT isolated_worker"
                    );
                }

                if (command === "COMMIT") {
                    return db.query(
                        "RELEASE SAVEPOINT isolated_worker"
                    );
                }

                if (command === "ROLLBACK") {
                    return db.query(
                        "ROLLBACK TO SAVEPOINT isolated_worker"
                    );
                }

                return db.query(sql, params);
            },
            release() {}
        };

        let removalCalls = 0;

        async function fakeRemove(target) {
            assert.equal(target.id, ID);
            removalCalls++;

            if (removalCalls === 1) {
                const error = new Error(
                    "Simulated transient R2 failure"
                );
                error.code = "FAKE_R2_TEMPORARY";
                throw error;
            }

            return "REMOVED";
        }

        // Exercise the actual worker's failure path.
        const failed = await processOne(ID, {
            client: adapter,
            removeStoredObject: fakeRemove
        });

        assert.equal(failed, "RETRY_SCHEDULED");

        let state = await db.query(`
            SELECT state, attempt_count,
                   next_retry_at, last_error
            FROM basubasa_media_cleanup_queue
            WHERE media_id = $1
        `, [ID]);

        assert.equal(state.rows[0].state, "retry");
        assert.equal(state.rows[0].attempt_count, 1);
        assert.ok(state.rows[0].next_retry_at);
        assert.equal(
            state.rows[0].last_error,
            "FAKE_R2_TEMPORARY"
        );

        console.log("WORKER FAILURE AND RETRY: PASSED");

        // Make the simulated retry due immediately.
        await db.query(`
            UPDATE basubasa_media_cleanup_queue
            SET next_retry_at = NOW()
            WHERE media_id = $1
        `, [ID]);

        const recovered = await processOne(ID, {
            client: adapter,
            removeStoredObject: fakeRemove
        });

        assert.equal(recovered, "COMPLETE_REMOVED");

        state = await db.query(`
            SELECT state, attempt_count,
                   completed_at, next_retry_at
            FROM basubasa_media_cleanup_queue
            WHERE media_id = $1
        `, [ID]);

        assert.equal(state.rows[0].state, "complete");
        assert.equal(state.rows[0].attempt_count, 2);
        assert.ok(state.rows[0].completed_at);
        assert.equal(state.rows[0].next_retry_at, null);

        console.log("WORKER RETRY RECOVERY: PASSED");

        const audit = await db.query(`
            SELECT new_state
            FROM basubasa_media_cleanup_audit
            WHERE media_id = $1
            ORDER BY id
        `, [ID]);

        assert.deepEqual(
            audit.rows.map(row => row.new_state),
            ["candidate", "tombstoned", "retry", "complete"]
        );

        console.log("ACTUAL WORKER AUDIT EVENTS: PASSED");

    } finally {
        if (inOuterTransaction) {
            await db.query("ROLLBACK");
            console.log("ALL TEST DATABASE CHANGES: ROLLED BACK");
        }

        try {
            const verification = await db.query(`
                SELECT
                    m.deleted_at IS NULL AS media_unchanged,
                    NOT EXISTS (
                        SELECT 1
                        FROM basubasa_media_cleanup_queue q
                        WHERE q.media_id = m.id
                    ) AS queue_unchanged,
                    NOT EXISTS (
                        SELECT 1
                        FROM basubasa_media_cleanup_audit a
                        WHERE a.media_id = m.id
                    ) AS audit_unchanged
                FROM media_assets m
                WHERE m.id = $1
            `, [ID]);

            assert.deepEqual(verification.rows[0], {
                media_unchanged: true,
                queue_unchanged: true,
                audit_unchanged: true
            });

            console.log("PRODUCTION RECORDS: UNCHANGED");
        } finally {
            await db.end();
        }
    }

    console.log("REAL R2 DELETE CALLS: 0");
    console.log("REAL LOCAL DELETE CALLS: 0");

    console.log(
        "BASUBASA CLEANUP WORKER INTEGRATION: PASSED"
    );
}

main().catch(error => {
    console.error(
        "WORKER INTEGRATION FAILED:",
        error.code || error.message
    );
    process.exitCode = 1;
});
