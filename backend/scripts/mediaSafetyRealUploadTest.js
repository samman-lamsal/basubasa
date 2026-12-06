"use strict";

require("dotenv").config({ quiet: true });

const fs = require("node:fs/promises");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");
const sharp = require("sharp");
const pool = require("../db");

const ADMIN_ID = "4d2b6a6f-3ae4-4ba6-8a37-8c8873406a71";
const CHECKPOINT = "/tmp/basubasa-media-e2e-state.json";
const LOCAL_API = "http://127.0.0.1:3000";
const PUBLIC_API = "https://basubasa.com";

async function request(url, options) {
    const response = await fetch(url, {
        ...options,
        signal: AbortSignal.timeout(45000)
    });

    const body = await response.json().catch(() => ({}));

    if (!response.ok) {
        throw new Error(
            `HTTP ${response.status}: ${
                body.error || "Request failed"
            }`
        );
    }

    return body;
}

async function saveState(state, first = false) {
    await fs.writeFile(
        CHECKPOINT,
        JSON.stringify(state, null, 2) + "\n",
        {
            mode: 0o600,
            flag: first ? "wx" : "w"
        }
    );
}

(async () => {
    try {
        console.log("=== REAL BASUBASA UPLOAD TEST ===");

        try {
            await fs.access(CHECKPOINT);
            throw new Error(
                "Previous E2E test exists. Inspect it before creating another."
            );
        } catch (error) {
            if (error.code !== "ENOENT") throw error;
        }

        assert.ok(
            process.env.JWT_ACCESS_SECRET,
            "JWT configuration unavailable"
        );

        assert.equal(
            process.env.BASUBASA_REQUIRE_LOCAL_MEDIA_APPROVAL,
            "1"
        );

        const account = await pool.query(
            `SELECT id, auth_version, role, status,
                    email_verified_at
             FROM accounts
             WHERE id = $1`,
            [ADMIN_ID]
        );

        assert.equal(account.rowCount, 1);
        const admin = account.rows[0];

        assert.equal(admin.role, "admin");
        assert.equal(admin.status, "active");
        assert.ok(admin.email_verified_at);

        const token = jwt.sign(
            {
                sub: admin.id,
                authVersion: admin.auth_version
            },
            process.env.JWT_ACCESS_SECRET,
            {
                algorithm: "HS256",
                expiresIn: "90s"
            }
        );

        const auth = {
            Authorization: `Bearer ${token}`
        };

        console.log("ADMIN AUTHENTICATION: PREPARED");

        // Harmless synthetic image, no personal content.
        const image = await sharp({
            create: {
                width: 128,
                height: 128,
                channels: 3,
                background: {
                    r: 32,
                    g: 180,
                    b: 75
                }
            }
        }).png().toBuffer();

        const form = new FormData();

        form.append(
            "image",
            new Blob([image], { type: "image/png" }),
            "basubasa-safety-test.png"
        );

        console.log("=== UPLOAD IMAGE THROUGH REAL API ===");

        const uploaded = await request(
            LOCAL_API + "/api/media/image",
            {
                method: "POST",
                headers: auth,
                body: form
            }
        );

        assert.equal(uploaded.success, true);
        assert.ok(uploaded.media?.id);

        const mediaId = uploaded.media.id;

        // Save the media ID immediately. A later failure must
        // not cause an accidental duplicate test upload.
        const state = {
            mediaId,
            postId: null,
            createdAt: new Date().toISOString()
        };

        await saveState(state, true);

        console.log("IMAGE UPLOAD: HTTP 201");
        console.log("Media ID:", mediaId);

        console.log("=== ATTACH IMAGE TO TEST POST ===");

        const created = await request(
            LOCAL_API + "/api/posts",
            {
                method: "POST",
                headers: {
                    ...auth,
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({
                    content:
                        "Basubasa moderation integration test — harmless green image. Temporary test post.",
                    mediaId,
                    lifetime: "forever"
                })
            }
        );

        assert.equal(created.success, true);
        assert.ok(created.post?.id);

        state.postId = created.post.id;
        await saveState(state);

        console.log("POST CREATION: HTTP 201");
        console.log("Post ID:", state.postId);

        console.log("=== VERIFY STORAGE AND MODERATION JOB ===");

        const result = await pool.query(
            `SELECT m.storage_provider,
                    m.public_delivery_status,
                    j.status AS safety_status
             FROM media_assets m
             LEFT JOIN media_safety_jobs j
               ON j.media_id = m.id
             WHERE m.id = $1`,
            [mediaId]
        );

        assert.equal(result.rowCount, 1);

        const media = result.rows[0];

        assert.equal(media.storage_provider, "r2");
        assert.equal(media.public_delivery_status, "pending");
        assert.ok(media.safety_status);

        console.log("Storage:", media.storage_provider);
        console.log("Publication:", media.public_delivery_status);
        console.log("AI job:", media.safety_status);

        console.log("=== VERIFY PUBLIC DELIVERY BLOCKED ===");

        const publicResponse = await fetch(
            PUBLIC_API + "/api/media/public/" + mediaId,
            {
                redirect: "manual",
                signal: AbortSignal.timeout(15000)
            }
        );

        await publicResponse.body?.cancel().catch(() => {});

        assert.equal(
            publicResponse.status,
            404,
            "Pending image unexpectedly accessible"
        );

        console.log("PENDING PUBLIC MEDIA: HTTP 404");
        console.log("PUBLICATION BEFORE APPROVAL: BLOCKED");
        console.log("TEST STATE SAVED:", CHECKPOINT);

        console.log(
            "BASUBASA REAL UPLOAD PENDING GATE: PASSED"
        );

    } catch (error) {
        console.error(
            "REAL UPLOAD TEST FAILED:",
            error.message
        );
        console.error(
            "If an upload was created, do not rerun before inspecting the saved test state."
        );

        process.exitCode = 1;

    } finally {
        await pool.end();
    }
})();
