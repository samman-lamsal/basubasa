"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { Pool } = require("pg");
require("dotenv").config({ path: path.resolve(__dirname, "../.env.test"), override: true });
assert.equal(process.env.NODE_ENV, "test");
assert.equal(process.env.DB_NAME, "socialapp_test");
assert.equal(process.env.DB_HOST, "/var/run/postgresql");
assert.equal(process.env.DB_USER, "samman");
const outbox = process.env.BASUBASA_EMAIL_CHANGE_TEST_OUTBOX;
assert.ok(outbox && outbox.startsWith("/tmp/basubasa-email-change-"));
const pool = new Pool({ host: "/var/run/postgresql", user: "samman", database: "socialapp_test" });
const users = [];
const BASE = "http://127.0.0.1:3001";
const password = "EmailChangeSecurity123!";

async function api(url, method = "GET", body, token) {
    const headers = {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await fetch(BASE + url, { method, headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() };
}
function status(response, expected) { assert.equal(response.status, expected, JSON.stringify(response.body)); }
function messages() { return fs.readFileSync(outbox, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse); }
async function user(label) {
    const id = crypto.randomBytes(7).toString("hex");
    const username = `email${label}${id}`;
    const email = `${username}@basubasa.invalid`;
    const result = await api("/api/auth/register", "POST", {
        accountType: "normal", username, displayName: "Email Change Test", email, password
    });
    status(result, 201);
    const accountId = result.body.account.id;
    users.push(accountId);
    await pool.query("UPDATE accounts SET email_verified_at = NOW() WHERE id = $1", [accountId]);
    return { email, accountId };
}
async function login(email) {
    const result = await api("/api/auth/login", "POST", { email, password });
    status(result, 200);
    return result.body;
}

test("secure email change flow uses isolated test emails only", async () => {
    const db = await pool.query("SELECT current_database() AS name");
    assert.equal(db.rows[0].name, "socialapp_test");
    try {
        const alice = await user("alice");
        const bob = await user("bob");
        const loginA = await login(alice.email);
        const loginB = await login(alice.email);
        const nextEmail = `updated${crypto.randomBytes(5).toString("hex")}@basubasa.invalid`;
        const endpoint = "/api/account-settings/email/change";
        status(await api(endpoint + "/request", "POST", {
            newEmail: nextEmail, currentPassword: "wrong-password"
        }, loginA.accessToken), 403);
        status(await api(endpoint + "/request", "POST", {
            newEmail: bob.email, currentPassword: password
        }, loginA.accessToken), 202);
        assert.equal(messages().filter(x => x.type === "change-confirm").length, 0);

        const requested = await api(endpoint + "/request", "POST", {
            newEmail: nextEmail, currentPassword: password
        }, loginA.accessToken);
        status(requested, 202);
        const token = messages().find(x => x.type === "change-confirm" && x.to === nextEmail)?.token;
        assert.match(token, /^[a-f0-9]{64}$/);
        assert.equal((await pool.query("SELECT email FROM accounts WHERE id=$1", [alice.accountId])).rows[0].email, alice.email);
        status(await api(endpoint + "/request", "POST", {
            newEmail: nextEmail, currentPassword: password
        }, loginA.accessToken), 429);
        status(await api(endpoint + "/confirm", "POST", { token: "not-a-token" }), 400);
        status(await api(endpoint + "/confirm", "POST", { token }), 200);
        status(await api(endpoint + "/confirm", "POST", { token }), 400);
        assert.equal((await pool.query("SELECT email FROM accounts WHERE id=$1", [alice.accountId])).rows[0].email, nextEmail);
        assert.ok(messages().some(x => x.type === "change-notice" && x.to === alice.email));
        status(await api("/api/auth/me", "GET", undefined, loginA.accessToken), 401);
        status(await api("/api/auth/me", "GET", undefined, loginB.accessToken), 401);
        status(await api("/api/auth/refresh", "POST", { refreshToken: loginA.refreshToken }), 401);
        status(await api("/api/auth/login", "POST", { email: alice.email, password }), 401);
        const loginNew = await login(nextEmail);
        status(await api("/api/auth/me", "GET", undefined, loginNew.accessToken), 200);
        console.log("EMAIL CHANGE, REPLAY BLOCK, SESSION REVOCATION, OLD-EMAIL NOTICE: PASSED");

        // Expiry is tested on synthetic request rows only.
        await pool.query("UPDATE email_change_requests SET created_at = NOW() - INTERVAL '11 minutes' WHERE account_id=$1", [alice.accountId]);
        const thirdEmail = `third${crypto.randomBytes(5).toString("hex")}@basubasa.invalid`;
        status(await api(endpoint + "/request", "POST", {
            newEmail: thirdEmail, currentPassword: password
        }, loginNew.accessToken), 202);
        const thirdToken = messages().find(x => x.type === "change-confirm" && x.to === thirdEmail)?.token;
        assert.match(thirdToken, /^[a-f0-9]{64}$/);
        await pool.query("UPDATE email_change_requests SET created_at=NOW() - INTERVAL '31 minutes', expires_at=NOW() - INTERVAL '1 second' WHERE token_hash=$1", [crypto.createHash("sha256").update(thirdToken).digest("hex")]);
        status(await api(endpoint + "/confirm", "POST", { token: thirdToken }), 400);
        assert.equal((await pool.query("SELECT email FROM accounts WHERE id=$1", [alice.accountId])).rows[0].email, nextEmail);
        console.log("EXPIRED CONFIRMATION LINK: REJECTED");
    } finally {
        for (const id of users) await pool.query("DELETE FROM accounts WHERE id=$1", [id]);
        await pool.end();
    }
});
