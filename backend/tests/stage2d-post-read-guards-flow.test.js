"use strict";
// ONLY use disposable socialapp_test, never production or staging.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const path = require("node:path");
const { Pool } = require("pg");
require("dotenv").config({ path: path.join(__dirname, "..", ".env.test"), override: true });
for (const [key,value] of Object.entries({
    NODE_ENV: "test", DB_NAME: "socialapp_test", DB_HOST: "/var/run/postgresql", DB_USER: "samman"
})) assert.equal(process.env[key], value, `Unsafe test environment: ${key}`);
const db = new Pool({ host: "/var/run/postgresql", user: "samman", database: "socialapp_test" });
const base = "http://127.0.0.1:3001";
async function api(route, method="GET", body, token) {
    const headers = {};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (token) headers.Authorization = `Bearer ${token}`;
    const response = await fetch(base + route, {
        method, headers,
        ...(body === undefined ? {} : {body: JSON.stringify(body)})
    });
    return {status: response.status, body: await response.json().catch(() => null)};
}
function expect(got, status) {
    assert.equal(got.status, status,
        `Expected ${status}; got ${got.status}: ${JSON.stringify(got.body)}`);
}
async function make(prefix) {
    const suffix = crypto.randomBytes(6).toString("hex");
    const email = `${prefix}${suffix}@basubasa.invalid`;
    const username = `${prefix}${suffix}`;
    const password = "BasubasaStage2DAudit123!";
    const reg = await api("/api/auth/register", "POST",
        {accountType: "normal", email, password, username, displayName: prefix});
    expect(reg, 201);
    const id = reg.body.account.id;
    assert.equal((await db.query("UPDATE accounts SET email_verified_at=NOW() WHERE id=$1", [id])).rowCount, 1);
    const login = await api("/api/auth/login", "POST", {email, password});
    expect(login, 200);
    return {id, token: login.body.accessToken};
}
test("related post reads cannot bypass blocks, deletion, expiry or private follow permissions", async () => {
    assert.equal((await db.query("SELECT current_database() AS name")).rows[0].name, "socialapp_test");
    await db.query("TRUNCATE TABLE accounts CASCADE");
    try {
        const author = await make("guardauthor");
        const visitor = await make("guardviewer");
        const created = await api("/api/posts", "POST", {content:"Post read visibility guard test"}, author.token);
        expect(created,201);
        const id=created.body.post.id;
        expect(await api("/api/comments", "POST", {postId:id,content:"visible comment"},visitor.token),201);
        expect(await api("/api/reactions", "POST", {postId:id,reaction:"like"},visitor.token),200);
        expect(await api(`/api/saved/${id}`,"POST",undefined,visitor.token),200);
        const endpoints = [`/api/comments/${id}`, `/api/reactions/${id}`, `/api/saved/${id}/status`];
        for (const route of endpoints) expect(await api(route,"GET",undefined,visitor.token),200);
        expect(await api(`/api/posts/${id}`,"GET",undefined,visitor.token),200);
        expect(await api("/api/blocks","POST",{accountId:visitor.id},author.token),200);
        expect(await api(`/api/posts/${id}`,"GET",undefined,visitor.token),404);
        for (const route of endpoints) expect(await api(route,"GET",undefined,visitor.token),404);
        // Anonymous requests can still see a PUBLIC post even if a member was blocked.
        expect(await api(`/api/comments/${id}`),200);
        expect(await api("/api/blocks","DELETE",{accountId:visitor.id},author.token),200);
        for (const route of endpoints) expect(await api(route,"GET",undefined,visitor.token),200);
        await db.query("UPDATE posts SET expires_at=NOW()-INTERVAL '1 minute' WHERE id=$1",[id]);
        expect(await api(`/api/posts/${id}`),404);
        for (const route of endpoints) expect(await api(route,"GET",undefined,visitor.token),404);
        expect(await api(`/api/comments/${id}`),404);
        await db.query("UPDATE posts SET expires_at=NULL, deleted_at=NOW() WHERE id=$1",[id]);
        for (const route of endpoints) expect(await api(route,"GET",undefined,visitor.token),404);
        // A separate post switched private must remain readable to the owner.
        const another = await api("/api/posts","POST",{content:"owner privacy test"},author.token);
        expect(another,201);
        await db.query("UPDATE normal_profiles SET is_private=TRUE WHERE account_id=$1",[author.id]);
        for (const endpoint of [
            `/api/comments/${another.body.post.id}`, `/api/reactions/${another.body.post.id}`
        ]) {
            expect(await api(endpoint),404);
            expect(await api(endpoint,"GET",undefined,author.token),200);
        }
        console.log("# BLOCKED / EXPIRED / DELETED / PRIVATE POST RELATED READS: PROTECTED");
    } finally {
        await db.query("TRUNCATE TABLE accounts CASCADE");
        await db.end();
    }
});
