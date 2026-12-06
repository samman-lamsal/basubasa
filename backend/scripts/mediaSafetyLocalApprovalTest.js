"use strict";

require("dotenv").config({ quiet: true });

const fs = require("node:fs/promises");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");
const pool = require("../db");

const ADMIN_ID =
    "4d2b6a6f-3ae4-4ba6-8a37-8c8873406a71";

const STATE_FILE =
    "/tmp/basubasa-local-e2e-state.json";

const UUID =
    /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

async function checkPublic(key) {
    const response = await fetch(
        "https://basubasa.com/media/" + key,
        {
            headers: { Range: "bytes=0-11" },
            redirect: "manual",
            signal: AbortSignal.timeout(15000)
        }
    );

    const status = response.status;
    await response.body?.cancel().catch(() => {});
    return status;
}

async function main() {
    console.log("=== LOCAL IMAGE AI MODERATION TEST ===");

    const state = JSON.parse(
        await fs.readFile(STATE_FILE, "utf8")
    );

    for (const key of ["mediaId", "postId", "accountId"]) {
        assert.ok(UUID.test(state[key]), "Invalid " + key);
    }

    assert.notEqual(state.accountId, ADMIN_ID);

    const found = await pool.query(
        `SELECT
            m.owner_account_id,
            m.storage_provider,
            m.status AS media_status,
            m.deleted_at,
            m.mime_type,
            m.media_type,
            m.object_key,
            m.public_delivery_status,
            j.status AS scan_status,
            j.model_provider,
            j.completed_at,
            j.last_error_code,
            j.result_summary,
            EXISTS (
                SELECT 1
                FROM posts p
                WHERE p.id = $2
                  AND p.media_id = m.id
                  AND p.account_id = m.owner_account_id
                  AND p.deleted_at IS NULL
                  AND (
                      p.expires_at IS NULL
                      OR p.expires_at > NOW()
                  )
            ) AS valid_post
         FROM media_assets m
         LEFT JOIN media_safety_jobs j
           ON j.media_id = m.id
         WHERE m.id = $1`,
        [state.mediaId, state.postId]
    );

    assert.equal(found.rowCount, 1);
    const media = found.rows[0];

    assert.equal(media.owner_account_id, state.accountId);
    assert.equal(media.storage_provider, "local");
    assert.equal(media.media_status, "ready");
    assert.equal(media.deleted_at, null);
    assert.equal(media.media_type, "image");
    assert.equal(media.mime_type, "image/webp");
    assert.equal(media.valid_post, true);

    console.log("LOCAL IMAGE AND POST: VERIFIED");
    console.log("AI scan status:", media.scan_status);
    console.log(
        "Publication status:",
        media.public_delivery_status
    );

    if (media.scan_status !== "clear") {
        console.log("MODERATOR APPROVAL: NOT ATTEMPTED");

        if (["queued", "processing"].includes(
            media.scan_status
        )) {
            console.log(
                "WAIT: Automatic scanner has not finished."
            );
            console.log(
                "Rerun this test after the next worker cycle."
            );
        } else {
            console.log(
                "REVIEW REQUIRED: Investigate scan status."
            );
        }

        return;
    }

    assert.equal(media.model_provider, "openai");
    assert.ok(media.completed_at);
    assert.equal(media.last_error_code, null);
    assert.equal(media.result_summary?.flagged, false);
    assert.deepEqual(
        media.result_summary?.triggered_categories,
        []
    );

    console.log("REAL OPENAI IMAGE SCAN: CLEAR");

    if (media.public_delivery_status === "pending") {
        const before = await checkPublic(media.object_key);

        assert.equal(
            before,
            403,
            "Pending image was publicly accessible"
        );

        console.log("BEFORE APPROVAL: HTTP 403");

        const result = await pool.query(
            `SELECT auth_version, role, status,
                    email_verified_at
             FROM accounts
             WHERE id = $1`,
            [ADMIN_ID]
        );

        assert.equal(result.rowCount, 1);

        const admin = result.rows[0];
        assert.equal(admin.role, "admin");
        assert.equal(admin.status, "active");
        assert.ok(admin.email_verified_at);

        const token = jwt.sign(
            {
                sub: ADMIN_ID,
                authVersion: admin.auth_version
            },
            process.env.JWT_ACCESS_SECRET,
            {
                algorithm: "HS256",
                expiresIn: "90s"
            }
        );

        console.log(
            "=== REAL AUTHENTICATED ADMIN APPROVAL ==="
        );

        const response = await fetch(
            "http://127.0.0.1:3000/api/media-review/" +
                state.mediaId + "/approve",
            {
                method: "POST",
                headers: {
                    Authorization: `Bearer ${token}`,
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({
                    note:
                        "Controlled local media safety test. Synthetic green image; completed clear AI scan."
                }),
                signal: AbortSignal.timeout(15000)
            }
        );

        const body = await response.json();

        if (response.status !== 200 ||
            body.success !== true) {
            throw new Error(
                "Approval HTTP " + response.status +
                ": " + (body.error || "Unknown error")
            );
        }

        console.log("ADMIN APPROVAL: HTTP 200");
    } else {
        assert.equal(
            media.public_delivery_status,
            "approved",
            "Unexpected publication state"
        );

        console.log("PREVIOUS APPROVAL: DETECTED");
    }

    console.log("=== VERIFY MODERATOR AUDIT ===");

    const audited = await pool.query(
        `SELECT
            m.public_delivery_status,
            m.public_delivery_approved_at,
            EXISTS (
                SELECT 1
                FROM media_delivery_reviews r
                WHERE r.media_id = m.id
                  AND r.reviewer_account_id = $2
                  AND r.decision = 'approve'
            ) AS approved_by_admin
         FROM media_assets m
         WHERE m.id = $1`,
        [state.mediaId, ADMIN_ID]
    );

    assert.equal(audited.rowCount, 1);
    assert.equal(
        audited.rows[0].public_delivery_status,
        "approved"
    );
    assert.ok(
        audited.rows[0].public_delivery_approved_at
    );
    assert.equal(
        audited.rows[0].approved_by_admin,
        true
    );

    console.log("MODERATION AUDIT: VERIFIED");

    console.log("=== VERIFY LIVE HTTPS DELIVERY ===");

    const after = await checkPublic(media.object_key);

    assert.equal(
        after,
        206,
        "Approved image is not accessible through Nginx"
    );

    console.log("AFTER APPROVAL: HTTP 206");
    console.log("LOCAL IMAGE HTTPS DELIVERY: WORKING");

    console.log(
        "BASUBASA LOCAL IMAGE MODERATION E2E: PASSED"
    );
}

main()
    .catch(error => {
        console.error(
            "LOCAL MODERATION E2E FAILED:",
            error.code || error.message
        );
        process.exitCode = 1;
    })
    .finally(async () => {
        await pool.end();
    });
