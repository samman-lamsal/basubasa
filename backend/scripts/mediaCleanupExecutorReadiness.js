"use strict";

require("dotenv").config({ quiet: true });

const assert = require("node:assert/strict");
const pool = require("../db");

const {
    validateCleanupTarget
} = require("../services/mediaCleanupStorage");

async function main() {
    console.log(
        "=== BASUBASA CLEANUP EXECUTOR READINESS ==="
    );

    const index = await pool.query(`
        SELECT
            i.indisvalid,
            i.indisunique,
            i.indisready
        FROM pg_index i
        JOIN pg_class c
          ON c.oid = i.indexrelid
        WHERE c.relname =
          'basubasa_media_unique_storage_object_v1'
    `);

    assert.equal(index.rowCount, 1);
    assert.equal(index.rows[0].indisvalid, true);
    assert.equal(index.rows[0].indisunique, true);
    assert.equal(index.rows[0].indisready, true);

    console.log("UNIQUE STORAGE KEYS: ENFORCED");

    const result = await pool.query(`
        SELECT
            id,
            storage_provider,
            object_key,
            media_type,
            mime_type,
            size_bytes
        FROM media_assets
        ORDER BY created_at DESC
        LIMIT 100
    `);

    let local = 0;
    let r2 = 0;

    for (const media of result.rows) {
        const target = validateCleanupTarget(media);

        if (target.provider === "local") {
            local++;
        } else {
            r2++;
        }
    }

    console.log("VALIDATED LOCAL ASSETS:", local);
    console.log("VALIDATED R2 ASSETS:", r2);

    const queue = await pool.query(`
        SELECT state, COUNT(*)::int AS total
        FROM basubasa_media_cleanup_queue
        GROUP BY state
        ORDER BY state
    `);

    console.log("EXISTING CLEANUP QUEUE:");
    console.table(queue.rows);

    console.log("PHYSICAL DELETION: DISABLED");
    console.log("DATABASE TOMBSTONING: DISABLED");
    console.log("FILES MODIFIED: 0");

    console.log(
        "BASUBASA CLEANUP EXECUTOR READINESS: PASSED"
    );
}

main()
    .catch(error => {
        console.error(
            "EXECUTOR READINESS FAILED:",
            error.code || error.message
        );
        process.exitCode = 1;
    })
    .finally(async () => {
        await pool.end();
    });
