"use strict";

require("dotenv").config({ quiet: true });

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const jwt = require("jsonwebtoken");
const sharp = require("sharp");
const pool = require("../db");
const { shouldUseR2 } = require("../services/r2Rollout");

const ACCOUNT_ID = "d35993d8-d1da-4e48-b1f0-b06fcfff5799";
const CHECKPOINT = "/tmp/basubasa-second-r2-pilot.json";
const API = "http://127.0.0.1:3000";

async function request(path, options) {
    const response = await fetch(API + path, {
        ...options,
        signal: AbortSignal.timeout(45000)
    });

    const body = await response.json().catch(() => ({}));

    if (!response.ok || body.success !== true) {
        throw new Error(
            `HTTP ${response.status}: ${body.error || "Request failed"}`
        );
    }

    return body;
}

async function publicStatus(id) {
    const response = await fetch(
        `https://basubasa.com/api/media/public/${id}`,
        {
            redirect: "manual",
            cache: "no-store",
            signal: AbortSignal.timeout(15000)
        }
    );

    const status = response.status;
    await response.body?.cancel().catch(() => {});
    return status;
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

async function main() {
    console.log("=== SECOND ACCOUNT LIVE R2 TEST ===");

    try {
        await fs.access(CHECKPOINT);
        throw new Error(
            "Previous test checkpoint exists. Do not create a duplicate."
        );
    } catch (error) {
        if (error.code !== "ENOENT") throw error;
    }

    assert.equal(shouldUseR2(ACCOUNT_ID), true);
    assert.equal(
        process.env.BASUBASA_PUBLIC_R2_DELIVERY,
        "1"
    );

    const chunks = [];
    for await (const chunk of process.stdin) {
        chunks.push(Buffer.from(chunk));
    }

    const [email, password] =
        Buffer.concat(chunks).toString("utf8").split("\n");

    assert.ok(email?.trim());
    assert.ok(password);

    const login = await request("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            email: email.trim(),
            password
        })
    });

    assert.ok(login.accessToken);

    const decoded = jwt.verify(
        login.accessToken,
        process.env.JWT_ACCESS_SECRET
    );

    assert.equal(decoded.sub, ACCOUNT_ID);

    console.log("SECOND ACCOUNT LOGIN: PASSED");

    const auth = {
        Authorization: `Bearer ${login.accessToken}`
    };

    const image = await sharp({
        create: {
            width: 128,
            height: 128,
            channels: 3,
            background: { r: 35, g: 175, b: 85 }
        }
    }).png().toBuffer();

    const form = new FormData();
    form.append(
        "image",
        new Blob([image], { type: "image/png" }),
        "basubasa-r2-routing-test.png"
    );

    console.log("=== REAL UPLOAD ===");

    const uploaded = await request("/api/media/image", {
        method: "POST",
        headers: auth,
        body: form
    });

    assert.ok(uploaded.media?.id);

    const state = {
        mediaId: uploaded.media.id,
        postId: null,
        accountId: ACCOUNT_ID
    };

    console.log("Uploaded media:", state.mediaId);

    await saveState(state, true);

    const mediaResult = await pool.query(
        `SELECT storage_provider,
                public_delivery_status,
                owner_account_id
         FROM media_assets
         WHERE id = $1`,
        [state.mediaId]
    );

    assert.equal(mediaResult.rowCount, 1);

    const media = mediaResult.rows[0];

    assert.equal(media.owner_account_id, ACCOUNT_ID);
    assert.equal(media.storage_provider, "r2");
    assert.equal(media.public_delivery_status, "pending");

    console.log("ACTUAL STORAGE: CLOUDFLARE R2");
    console.log("PUBLICATION: PENDING");

    console.log("=== CREATE TEMPORARY TEST POST ===");

    const created = await request("/api/posts", {
        method: "POST",
        headers: {
            ...auth,
            "Content-Type": "application/json"
        },
        body: JSON.stringify({
            content:
                "Basubasa temporary R2 routing verification. Harmless test image.",
            mediaId: state.mediaId
        })
    });

    assert.ok(created.post?.id);
    state.postId = created.post.id;
    await saveState(state);

    const before = await publicStatus(state.mediaId);
    assert.equal(before, 404);

    console.log("PENDING IMAGE ACCESS: HTTP 404");

    console.log("=== DELETE TEMPORARY POST ===");

    const deleted = await request(
        "/api/posts/" + state.postId,
        {
            method: "DELETE",
            headers: auth
        }
    );

    assert.equal(deleted.deleted, true);

    const dbResult = await pool.query(
        `SELECT deleted_at
         FROM posts
         WHERE id = $1 AND media_id = $2`,
        [state.postId, state.mediaId]
    );

    assert.ok(dbResult.rows[0]?.deleted_at);

    const after = await publicStatus(state.mediaId);
    assert.equal(after, 404);

    console.log("TEST POST: DELETED");
    console.log("PUBLIC IMAGE ACCESS: BLOCKED");

    await fs.unlink(CHECKPOINT);

    console.log("TEST CHECKPOINT: CLEARED");
    console.log("SECOND ACCOUNT LIVE R2 ROUTING: PASSED");
}

main()
    .catch(error => {
        console.error(
            "R2 PILOT TEST FAILED:",
            error.code || error.message
        );
        console.error(
            "Do not rerun until any saved checkpoint is inspected."
        );
        process.exitCode = 1;
    })
    .finally(async () => {
        await pool.end();
    });
