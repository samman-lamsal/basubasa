"use strict";

require("dotenv").config({ quiet: true });

const fs = require("node:fs/promises");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");
const pool = require("../db");

const FILE = "/tmp/basubasa-local-e2e-state.json";
const EXPECTED_POST = "b5c49a21-55ee-4df9-813c-6d8e12b9870a";
const EXPECTED_MEDIA = "5b51b78c-7112-4075-9388-202947bec388";

async function publicStatus(key) {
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
    console.log("=== LOCAL TEST POST CLEANUP ===");

    const state = JSON.parse(
        await fs.readFile(FILE, "utf8")
    );

    assert.equal(state.postId, EXPECTED_POST);
    assert.equal(state.mediaId, EXPECTED_MEDIA);

    const found = await pool.query(
        `SELECT p.id, p.account_id, p.content,
                p.deleted_at,
                m.owner_account_id,
                m.storage_provider,
                m.object_key
         FROM posts p
         JOIN media_assets m ON m.id = p.media_id
         WHERE p.id = $1 AND p.media_id = $2`,
        [state.postId, state.mediaId]
    );

    assert.equal(found.rowCount, 1);

    const post = found.rows[0];

    assert.equal(post.account_id, state.accountId);
    assert.equal(post.owner_account_id, state.accountId);
    assert.equal(post.storage_provider, "local");

    assert.ok(
        post.content.startsWith(
            "Basubasa local-media moderation integration test"
        )
    );

    assert.equal(
        post.object_key,
        `posts/images/${state.mediaId}.webp`
    );

    console.log("TEST POST IDENTITY: VERIFIED");

    if (post.deleted_at === null) {
        const chunks = [];

        for await (const chunk of process.stdin) {
            chunks.push(Buffer.from(chunk));
        }

        const [email, password] = Buffer.concat(chunks)
            .toString("utf8")
            .split("\n");

        assert.ok(email?.trim());
        assert.ok(password);

        const loginResponse = await fetch(
            "http://127.0.0.1:3000/api/auth/login",
            {
                method: "POST",
                headers: {
                    "Content-Type": "application/json"
                },
                body: JSON.stringify({
                    email: email.trim(),
                    password
                }),
                signal: AbortSignal.timeout(15000)
            }
        );

        const login = await loginResponse.json();

        assert.equal(loginResponse.status, 200);
        assert.ok(login.accessToken);

        const decoded = jwt.verify(
            login.accessToken,
            process.env.JWT_ACCESS_SECRET
        );

        assert.equal(
            decoded.sub,
            state.accountId,
            "Login must use the same second account"
        );

        console.log("POST OWNER: AUTHENTICATED");

        const before = await publicStatus(post.object_key);

        assert.equal(before, 206);
        console.log("BEFORE DELETION: HTTP 206");

        const response = await fetch(
            "http://127.0.0.1:3000/api/posts/" +
                state.postId,
            {
                method: "DELETE",
                headers: {
                    Authorization:
                        `Bearer ${login.accessToken}`
                },
                signal: AbortSignal.timeout(15000)
            }
        );

        const result = await response.json();

        assert.equal(response.status, 200);
        assert.equal(result.success, true);
        assert.equal(result.deleted, true);

        console.log("TEST POST DELETION: HTTP 200");
    } else {
        console.log("TEST POST: ALREADY DELETED");
    }

    const verified = await pool.query(
        `SELECT deleted_at
         FROM posts
         WHERE id = $1 AND media_id = $2`,
        [state.postId, state.mediaId]
    );

    assert.ok(verified.rows[0]?.deleted_at);

    console.log("DATABASE SOFT DELETION: VERIFIED");

    const after = await publicStatus(post.object_key);

    assert.equal(
        after,
        403,
        "Deleted local image is still publicly accessible"
    );

    console.log("AFTER DELETION: HTTP 403");
    console.log("PUBLIC IMAGE ACCESS: BLOCKED");

    await fs.unlink(FILE);

    console.log("TEST CHECKPOINT: CLEARED");
    console.log("BASUBASA LOCAL TEST CLEANUP: PASSED");
}

main()
    .catch(error => {
        console.error("CLEANUP FAILED:", error.message);
        console.error("Test checkpoint retained.");
        process.exitCode = 1;
    })
    .finally(async () => {
        await pool.end();
    });
