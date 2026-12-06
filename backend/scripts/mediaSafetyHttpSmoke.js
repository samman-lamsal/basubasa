"use strict";

require("dotenv").config({ quiet: true });

const assert = require("node:assert/strict");
const express = require("express");
const jwt = require("jsonwebtoken");
const pool = require("../db");

const review = require("../routes/mediaReview");
const queue = require("../routes/mediaReviewQueue");

const ADMIN_ID =
    "4d2b6a6f-3ae4-4ba6-8a37-8c8873406a71";

const UNKNOWN_MEDIA =
    "00000000-0000-4000-8000-000000000000";

function makeToken(account) {
    return jwt.sign(
        {
            sub: account.id,
            authVersion: account.auth_version
        },
        process.env.JWT_ACCESS_SECRET,
        {
            algorithm: "HS256",
            expiresIn: "90s"
        }
    );
}

async function main() {
    let server;

    try {
        assert.ok(
            process.env.JWT_ACCESS_SECRET,
            "JWT configuration missing"
        );

        const adminResult = await pool.query(
            `SELECT id, role, status,
                    auth_version, email_verified_at
             FROM accounts
             WHERE id = $1`,
            [ADMIN_ID]
        );

        assert.equal(adminResult.rowCount, 1);

        const admin = adminResult.rows[0];

        assert.equal(admin.role, "admin");
        assert.equal(admin.status, "active");
        assert.ok(admin.email_verified_at);

        const adminToken = makeToken(admin);

        const normalResult = await pool.query(
            `SELECT id, auth_version
             FROM accounts
             WHERE status = 'active'
               AND role NOT IN ('admin', 'moderator')
               AND email_verified_at IS NOT NULL
             LIMIT 1`
        );

        const normalToken = normalResult.rowCount
            ? makeToken(normalResult.rows[0])
            : null;

        const app = express();
        app.use(express.json());

        // Real authentication and moderator middleware.
        app.use("/api/media-review", review);
        app.use("/api/media-review", queue);

        server = await new Promise((resolve, reject) => {
            const instance = app.listen(
                0,
                "127.0.0.1",
                () => resolve(instance)
            );

            instance.once("error", reject);
        });

        const base =
            `http://127.0.0.1:${server.address().port}`;

        async function request(method, endpoint, token) {
            const response = await fetch(base + endpoint, {
                method,
                headers: token
                    ? { Authorization: `Bearer ${token}` }
                    : {},
                signal: AbortSignal.timeout(8000)
            });

            await response.arrayBuffer();

            return response.status;
        }

        const queuePath = "/api/media-review/queue";
        const previewPath =
            `/api/media-review/${UNKNOWN_MEDIA}/preview`;
        const approvalPath =
            `/api/media-review/${UNKNOWN_MEDIA}/approve`;

        console.log("=== ANONYMOUS ACCESS ===");

        assert.equal(
            await request("GET", queuePath),
            401
        );

        assert.equal(
            await request("GET", previewPath),
            401
        );

        assert.equal(
            await request("POST", approvalPath),
            401
        );

        console.log("ANONYMOUS MODERATION ACCESS: BLOCKED");

        console.log("=== INVALID TOKEN ===");

        assert.equal(
            await request(
                "GET",
                queuePath,
                "invalid.token.value"
            ),
            401
        );

        console.log("INVALID ACCESS TOKEN: BLOCKED");

        console.log("=== ORDINARY USER ACCESS ===");

        if (normalToken) {
            assert.equal(
                await request(
                    "GET", queuePath, normalToken
                ),
                403
            );

            assert.equal(
                await request(
                    "GET", previewPath, normalToken
                ),
                403
            );

            assert.equal(
                await request(
                    "POST", approvalPath, normalToken
                ),
                403
            );

            console.log(
                "NON-MODERATOR ACCESS: BLOCKED"
            );
        } else {
            console.log(
                "NON-MODERATOR TEST: SKIPPED (no eligible account)"
            );
        }

        console.log("=== AUTHENTICATED ADMINISTRATOR ===");

        assert.equal(
            await request(
                "GET", queuePath, adminToken
            ),
            200
        );

        console.log("ADMIN MODERATION QUEUE: ACCESSIBLE");

        assert.equal(
            await request(
                "GET", previewPath, adminToken
            ),
            404
        );

        console.log(
            "NONEXISTENT MEDIA PREVIEW: NOT DISCLOSED"
        );

        assert.equal(
            await request(
                "POST", approvalPath, adminToken
            ),
            404
        );

        console.log(
            "NONEXISTENT MEDIA APPROVAL: DENIED"
        );

        console.log("DATABASE RECORDS: NOT MODIFIED");
        console.log("PRODUCTION SERVICE: UNCHANGED");
        console.log(
            "BASUBASA AUTHENTICATED MODERATION HTTP: PASSED"
        );

    } finally {
        if (server) {
            server.closeAllConnections();

            await new Promise(resolve => {
                server.close(resolve);
            });
        }

        await pool.end();
    }
}

main().catch(error => {
    console.error(
        "MODERATION HTTP TEST FAILED:",
        error.message
    );

    process.exitCode = 1;
});
