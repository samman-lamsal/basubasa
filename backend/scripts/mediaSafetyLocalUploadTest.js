"use strict";

require("dotenv").config({ quiet: true });

const fs = require("node:fs/promises");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");
const sharp = require("sharp");
const pool = require("../db");
const { shouldUseR2 } = require("../services/r2Rollout");

const API = "http://127.0.0.1:3000";
const PUBLIC = "https://basubasa.com";

const ADMIN_ID = "4d2b6a6f-3ae4-4ba6-8a37-8c8873406a71";
const STATE_FILE = "/tmp/basubasa-local-e2e-state.json";

async function api(path, options) {
    const response = await fetch(API + path, {
        ...options,
        signal: AbortSignal.timeout(45000)
    });

    const body = await response.json().catch(() => ({}));

    if (!response.ok) {
        throw new Error(
            `HTTP ${response.status}: ${body.error || "Request failed"}`
        );
    }

    return body;
}

async function main() {
    console.log("=== BASUBASA LOCAL MEDIA E2E TEST ===");

    try {
        await fs.access(STATE_FILE);
        throw new Error(
            "Previous local test checkpoint exists. Do not create a duplicate."
        );
    } catch (error) {
        if (error.code !== "ENOENT") throw error;
    }

    assert.equal(
        process.env.BASUBASA_REQUIRE_LOCAL_MEDIA_APPROVAL,
        "1",
        "Strict local media protection is not enabled"
    );

    const chunks = [];
    for await (const chunk of process.stdin) {
        chunks.push(Buffer.from(chunk));
    }

    const input = Buffer.concat(chunks).toString("utf8");
    const [email, password] = input.split("\n");

    assert.ok(email?.trim(), "Email missing");
    assert.ok(password, "Password missing");

    console.log("=== AUTHENTICATE SECOND ACCOUNT ===");

    const login = await api("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            email: email.trim(),
            password
        })
    });

    assert.ok(login.accessToken, "Login response missing access token");

    const token = login.accessToken;
    const payload = jwt.verify(
        token,
        process.env.JWT_ACCESS_SECRET
    );

    assert.notEqual(
        payload.sub,
        ADMIN_ID,
        "Use your second account, not the administrator"
    );

    const account = await pool.query(
        `SELECT role, status, account_type,
                email_verified_at
         FROM accounts
         WHERE id = $1`,
        [payload.sub]
    );

    assert.equal(account.rowCount, 1);
    assert.equal(account.rows[0].status, "active");
    assert.ok(account.rows[0].email_verified_at);
    assert.ok(
        !["admin", "moderator"].includes(account.rows[0].role),
        "Test account must not be a moderator"
    );

    assert.equal(
        shouldUseR2(payload.sub),
        false,
        "Second account is unexpectedly in the R2 pilot"
    );

    console.log("SECOND VERIFIED ACCOUNT: AUTHENTICATED");
    console.log("LOCAL STORAGE ROUTING: CONFIRMED");

    const image = await sharp({
        create: {
            width: 128,
            height: 128,
            channels: 3,
            background: {
                r: 40,
                g: 180,
                b: 90
            }
        }
    }).png().toBuffer();

    const form = new FormData();

    form.append(
        "image",
        new Blob([image], { type: "image/png" }),
        "basubasa-local-test.png"
    );

    const authorization = {
        Authorization: `Bearer ${token}`
    };

    console.log("=== UPLOAD LOCAL IMAGE ===");

    const uploaded = await api("/api/media/image", {
        method: "POST",
        headers: authorization,
        body: form
    });

    assert.ok(uploaded.media?.id);

    const mediaId = uploaded.media.id;

    const state = {
        mediaId,
        postId: null,
        accountId: payload.sub,
        createdAt: new Date().toISOString()
    };

    // Save immediately so an interrupted test won't cause duplicates.
    await fs.writeFile(
        STATE_FILE,
        JSON.stringify(state, null, 2) + "\n",
        {
            mode: 0o600,
            flag: "wx"
        }
    );

    console.log("LOCAL IMAGE UPLOAD: SUCCESS");
    console.log("Media ID:", mediaId);

    console.log("=== CREATE TEST POST ===");

    const created = await api("/api/posts", {
        method: "POST",
        headers: {
            ...authorization,
            "Content-Type": "application/json"
        },
        body: JSON.stringify({
            content:
                "Basubasa local-media moderation integration test. Temporary harmless green image.",
            mediaId,
            lifetime: "forever"
        })
    });

    assert.ok(created.post?.id);

    state.postId = created.post.id;

    await fs.writeFile(
        STATE_FILE,
        JSON.stringify(state, null, 2) + "\n",
        { mode: 0o600 }
    );

    console.log("TEST POST: CREATED");
    console.log("Post ID:", state.postId);

    console.log("=== VERIFY DATABASE SAFETY ===");

    const result = await pool.query(
        `SELECT m.storage_provider,
                m.public_delivery_status,
                m.object_key,
                j.status AS scan_status
         FROM media_assets m
         LEFT JOIN media_safety_jobs j
           ON j.media_id = m.id
         WHERE m.id = $1
           AND m.owner_account_id = $2`,
        [mediaId, state.accountId]
    );

    assert.equal(result.rowCount, 1);

    const media = result.rows[0];

    assert.equal(media.storage_provider, "local");
    assert.equal(media.public_delivery_status, "pending");
    assert.ok(media.scan_status);

    console.log("STORAGE PROVIDER:", media.storage_provider);
    console.log("PUBLICATION STATUS:", media.public_delivery_status);
    console.log("AI JOB STATUS:", media.scan_status);

    console.log("=== VERIFY HTTPS ACCESS BLOCKED ===");

    const response = await fetch(
        PUBLIC + "/media/" + media.object_key,
        {
            redirect: "manual",
            headers: { Range: "bytes=0-11" },
            signal: AbortSignal.timeout(15000)
        }
    );

    const status = response.status;
    await response.body?.cancel().catch(() => {});

    assert.equal(
        status,
        403,
        "Pending local media unexpectedly publicly accessible"
    );

    console.log("PENDING IMAGE: HTTP 403");
    console.log("PUBLIC ACCESS BEFORE APPROVAL: BLOCKED");
    console.log("TEST CHECKPOINT:", STATE_FILE);
    console.log("BASUBASA LOCAL UPLOAD PENDING GATE: PASSED");
}

main()
    .catch(error => {
        console.error(
            "LOCAL TEST FAILED:",
            error.message
        );

        console.error(
            "Do not rerun before checking the saved test checkpoint."
        );

        process.exitCode = 1;
    })
    .finally(async () => {
        await pool.end();
    });
