"use strict";

// Offline tests only: no db module, dotenv, application server, or network.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { publicAuthor, identityResponseHeaders } = require("../services/postIdentity");
const { resolvePostOptions } = require("../services/postOptions");
const { getOrCreateAnonymousAlias } = require("../services/anonymousAlias");
const { assertPostMediaIdentity } = require("../services/postMediaIdentity");

const root = path.resolve(__dirname, "..");
const aliasId = "11111111-1111-4111-8111-111111111111";
const postId = "22222222-2222-4222-8222-222222222222";
const accountId = "33333333-3333-4333-8333-333333333333";
function source(relative) {
    const parts = relative.split("/");
    let target = root;
    for (const part of parts) {
        assert.ok(part !== ".." && part !== ".");
        target = path.join(target, part);
        assert.equal(fs.lstatSync(target).isSymbolicLink(), false, "No linked source files");
    }
    return fs.readFileSync(target, "utf8");
}

test("modified modules parse without executing application modules", () => {
    for (const name of [
        "routes/posts.js", "routes/profiles.js", "routes/search.js", "routes/saved.js",
        "routes/comments.js", "routes/reactions.js", "routes/notifications.js", "routes/localMediaAuth.js",
        "middleware/privatePostVisibility.js", "services/anonymousAlias.js", "services/postIdentity.js",
        "services/postOptions.js", "services/postMediaIdentity.js", "services/mediaPlaybackReference.js",
        "services/publicMediaAccess.js", "services/privateR2Access.js", "services/identitySchemaReadiness.js"
    ]) new vm.Script(source(name), { filename: name });
});

test("anonymous public identity never includes the normal profile or account ID", () => {
    const author = publicAuthor({ account_type: "normal", anonymous_alias_id: aliasId,
        public_alias: "anon_1234abcd", username: "must-not-leak", display_name: "must-not-leak",
        account_id: accountId });
    assert.deepEqual(author, { type: "anonymous", alias: "anon_1234abcd" });
    for (const public_alias of [null, undefined, "", "normal-name", "anon_1234abcd extra"]) {
        assert.equal(publicAuthor({ account_type: "normal", anonymous_alias_id: aliasId, public_alias }), null);
    }
    assert.equal(publicAuthor({ account_type: "anonymous", anonymous_alias_id: null }), null);
    assert.equal(publicAuthor({ account_type: null }), null);
    assert.equal(publicAuthor({ account_type: "normal", username: "legacy-name" }), null);
    assert.deepEqual(publicAuthor({ identity_mode: "normal", account_type: "normal", username: "public-name", display_name: "Public" }),
        { type: "normal", username: "public-name", displayName: "Public" });
});

test("legacy defaults and both post modes accept exactly the four lifetimes", () => {
    for (const accountType of ["normal", "anonymous"]) {
        assert.deepEqual(resolvePostOptions({}, accountType), { mode: accountType, lifetime: "forever", lifetimeHours: null });
    }
    for (const mode of ["normal", "anonymous"]) {
        for (const [lifetime, hours] of [["24h", 24], ["7d", 168], ["30d", 720], ["forever", null]]) {
            assert.deepEqual(resolvePostOptions({ postingMode: mode, lifetime }, "normal"),
                { mode, lifetime, lifetimeHours: hours });
        }
    }
    for (const lifetime of [null, 24, {}, [], "toString", "__proto__", "1d", "FOREVER"]) {
        assert.throws(() => resolvePostOptions({ lifetime }, "normal"));
    }
    for (const postingMode of [null, true, {}, "Normal", "other"]) {
        assert.throws(() => resolvePostOptions({ postingMode }, "normal"));
    }
    assert.throws(() => resolvePostOptions({ postingMode: "normal" }, "anonymous"));
    assert.throws(() => resolvePostOptions(null, "normal"));
});

test("alias collisions retry without aborting the caller transaction", async () => {
    const calls = [];
    const client = { async query(sql, values) {
        calls.push({ sql, values });
        if (calls.length <= 2) return { rowCount: 0, rows: [] };
        return { rowCount: 1, rows: [{ id: aliasId, public_alias: "anon_1234abcd" }] };
    } };
    assert.deepEqual(await getOrCreateAnonymousAlias(client, accountId, postId),
        { id: aliasId, publicAlias: "anon_1234abcd" });
    assert.equal(calls.length, 3);
    assert.match(calls[0].sql, /ON CONFLICT DO NOTHING/);
    assert.deepEqual(calls[1].values, [accountId, postId]);
    let queries = 0;
    const failed = { async query() { queries++; throw new Error("database unavailable"); } };
    await assert.rejects(getOrCreateAnonymousAlias(failed, accountId, postId), /database unavailable/);
    assert.equal(queries, 1);
});

test("concurrent-existing alias result is reused and exhausted collisions fail closed", async () => {
    let calls = 0;
    const existing = { async query() {
        calls++;
        return calls === 1 ? { rowCount: 0, rows: [] } :
            { rowCount: 1, rows: [{ id: aliasId, public_alias: "anon_1234abcd" }] };
    } };
    assert.equal((await getOrCreateAnonymousAlias(existing, accountId, postId)).id, aliasId);
    await assert.rejects(getOrCreateAnonymousAlias({ async query() { return { rowCount: 0, rows: [] }; } },
        accountId, postId), /ALIAS_GENERATION_FAILED/);
});

test("media reuse check locks only owned assets and rejects cross-context references", async () => {
    const calls = [];
    const client = { async query(sql, values) {
        calls.push({ sql, values });
        return { rowCount: 1, rows: [{ id: aliasId }] };
    } };
    await assert.rejects(assertPostMediaIdentity(client, aliasId, postId, true, accountId),
        { code: "POST_MEDIA_IDENTITY_CONFLICT" });
    assert.match(calls[0].sql, /owner_account_id = \$2 FOR UPDATE/);
    assert.deepEqual(calls[0].values, [aliasId, accountId]);
    assert.deepEqual(calls[1].values, [aliasId, postId, true]);
    let count = 0;
    await assert.rejects(assertPostMediaIdentity({ async query() { count++; return { rowCount: 0, rows: [] }; } },
        aliasId, postId, true, accountId), { code: "POST_MEDIA_UNAVAILABLE" });
    assert.equal(count, 1);
});

function postRoutes(db, filename = "routes/posts.js") {
    const handlers = new Map();
    const router = { use() {} };
    for (const method of ["get", "post", "patch", "delete"]) {
        router[method] = (route, ...chain) => handlers.set(`${method} ${route}`, chain.at(-1));
    }
    const dependencies = {
        express: { Router: () => router }, crypto: { randomUUID: () => postId }, "../db": db,
        "../services/safeErrorLog": { logError: () => {} },
        "../services/publicFailure": { postOptionsMessage: () => "err", postMediaMessage: () => "err", imageUploadMessage: () => "err", gifFailure: () => null },
        "../services/createRequestTransaction": {
            prepare: () => ({ key: "018f0000-0000-7000-8000-000000000000", operation: "post_create", payloadHash: "a".repeat(64) }),
            run: async (pool, ids, work) => {
                const client = typeof pool.connect === "function" ? await pool.connect() : pool;
                try {
                    await client.query("BEGIN");
                    const res = await work(client);
                    await client.query("COMMIT");
                    return res;
                } catch (e) {
                    await client.query("ROLLBACK");
                    throw e;
                } finally {
                    if (typeof client.release === "function") client.release();
                }
            },
            respondError: () => false
        },
        "../services/commentV2AccountScopedGate": async () => false,
        "../services/feedRanking": { feedOrder: () => "ORDER BY created_at DESC", rankFeedPage: (rows) => rows },
        "../services/postMediaIdentity": { assertPostMediaIdentity: async () => {} },
        "../services/mediaPublicUrl": () => { throw Error("Unexpected media access"); },
        "../services/mediaPlaybackReference": { postMediaFields: () => ({ mediaId: null, mediaUrl: null }) },
        "../services/anonymousAlias": { getOrCreateAnonymousAlias: async () => ({ id: aliasId, publicAlias: "anon_1234abcd" }) },
        "../services/postIdentity": require("../services/postIdentity"),
        "../services/postOptions": require("../services/postOptions"),
        "../services/accountWriterTransaction": async (pool, ids, fn) => fn({ query: (...a) => pool.query(...a), release() {} }),
        "../services/reelReadPolicy": { visibleReelNotificationSQL: "TRUE" },
        "../services/readCapability": { signedRead: async () => ({ outcome: "allow", decision: "allow", rows: [] }) },
        "../services/commentMutationProof": { signedMutation: () => ({ expiresAt: 1, signature: "stub" }) },
        "../services/identitySchemaReadiness": require("../services/identitySchemaReadiness"),
        "../services/createComment": () => async (req, res) => res.status(503).json({ success: false }),
        "../services/createCommentV2": () => async (req, res) => res.status(503).json({ success: false }),
        "../middleware/requireSessionBoundMutation": () => {},
        "../middleware/auth": () => {}, "../middleware/requireUnrestricted": () => {},
        "../middleware/optionalAuth": () => {}, "../middleware/privatePostVisibility": { fromParam() {}, fromBody() {}, fromReadableParam() {}, fromReadableBody() {} }
    };
    const sandbox = { module: { exports: {} }, process: { env: {} }, console: { error() {} }, Buffer,
        require(name) {
            assert.ok(Object.hasOwn(dependencies, name), `Unexpected dependency: ${name}`);
            return dependencies[name];
        } };
    vm.runInNewContext(source(filename), sandbox);
    return handlers;
}
function response() {
    return { code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
}

test("post route creates anonymous identity and passes lifetime hours into database arithmetic", async () => {
    for (const [lifetime, hours] of [["24h", 24], ["7d", 168], ["30d", 720], ["forever", null]]) {
        const queries = [];
        let released = false;
        const client = { release() { released = true; }, async query(sql, values) {
            queries.push({ sql, values });
            if (/INSERT INTO posts/.test(sql)) return { rowCount: 1, rows: [{ id: postId, content: "hello" }] };
            return { rowCount: 1, rows: [{ is_private: true }] };
        } };
        const routes = postRoutes({ connect: async () => client });
        const res = response();
        await routes.get("post /")({ body: { content: "hello", postingMode: "anonymous", lifetime },
            user: { id: accountId, accountType: "anonymous" } }, res);
        assert.equal(res.code, 201);
        assert.equal(JSON.stringify(res.body.post.author), JSON.stringify({ type: "anonymous", alias: "anon_1234abcd" }));
        const insert = queries.find(q => /INSERT INTO posts/.test(q.sql));
        assert.equal(insert.values[2], aliasId);
        assert.equal(insert.values[6], hours);
        assert.match(insert.sql, /CURRENT_TIMESTAMP.*INTERVAL '1 hour'/);
        assert.equal(queries.at(-1).sql, "COMMIT");
        assert.equal(released, true);
    }
});

test("direct post response fails closed on a missing alias and ignores normal-profile identity", async () => {
    for (const public_alias of ["anon_1234abcd", null]) {
        const routes = postRoutes({ async query() {
            return { rowCount: 1, rows: [{ id: postId, account_type: "normal", anonymous_alias_id: aliasId,
                public_alias, username: "must-not-leak", display_name: "must-not-leak" }] };
        } });
        const res = response();
        await routes.get("get /:postId")({ params: { postId }, user: { id: accountId } }, res);
        assert.equal(res.code, public_alias ? 200 : 404);
        assert.doesNotMatch(JSON.stringify(res.body), /must-not-leak/);
    }
});

test("identity-bearing responses forbid shared caching", () => {
    const headers = {};
    let continued = false;
    identityResponseHeaders({}, { set(key, value) { headers[key] = value; }, vary(value) { headers.Vary = value; } },
        () => { continued = true; });
    assert.match(headers["Cache-Control"], /private, no-store/);
    assert.equal(headers.Vary, "Authorization");
    assert.equal(continued, true);
});

test("anonymous owner reply: comment route delegates to reviewed DB routine (not direct INSERT)", () => {
    // BATCH1_COMMENT_V2_CONTRACT.md §Stale: the pre-routine direct-INSERT design is replaced.
    // routes/comments.js POST delegates to basubasa_comment_create_v1/v2 — mode persistence
    // lives inside the DB routine, not in a JS INSERT. This verifies the delegation is present.
    const src = fs.readFileSync(path.join(root, "routes/comments.js"), "utf8");
    assert.match(src, /basubasa_comment_create_v1|createCommentHandler|createComment/,
        "routes/comments.js must delegate to reviewed comment creation handler");
    assert.doesNotMatch(src, /INSERT INTO comments/,
        "routes/comments.js must not do direct table INSERT (mode persistence is inside DB routine)");
});

test("notification serialization honors actor alias even for a normal account", async () => {
    let query;
    const routes = postRoutes({ async query(sql) {
        query = sql;
        return { rowCount: 1, rows: [{ actor_account_id: accountId, account_type: "normal",
            anonymous_alias_id: aliasId, public_alias: "anon_1234abcd", username: "must-not-leak",
            display_name: "must-not-leak", created_at: "2026-10-14T00:00:00Z" }] };
    } }, "routes/notifications.js");
    const res = response();
    await routes.get("get /")({ query: {}, user: { id: accountId } }, res);
    assert.equal(res.code, 200);
    assert.equal(res.body.notifications[0].actor.type, "anonymous");
    assert.doesNotMatch(JSON.stringify(res.body), /must-not-leak/);
    assert.match(query, /COALESCE\(n.post_id, n.reel_id\)/);
    assert.match(query, /notification_post.expires_at > NOW\(\)/);
});

test("anonymous media response suppresses unknown URLs and internal owner metadata", () => {
    const sandbox = { module: { exports: {} }, process: { env: { PUBLIC_BASE_URL: "https://example.invalid" } },
        require(name) {
            if (name === "./postIdentity") return require("../services/postIdentity");
            assert.equal(name, "./mediaPublicUrl"); return () => null;
        } };
    vm.runInNewContext(source("services/mediaPlaybackReference.js"), sandbox);
    const { postMediaFields } = sandbox.module.exports;
    const unsafe = postMediaFields({ anonymous_alias_id: aliasId, media_id: postId,
        media_url: "https://example.invalid/users/must-not-leak/photo.webp", owner_account_id: accountId });
    assert.equal(unsafe.mediaId, null);
    assert.equal(unsafe.mediaUrl, null);
    const safe = postMediaFields({ anonymous_alias_id: aliasId, media_id: postId,
        public_alias: "anon_1234abcd",
        media_url: `https://example.invalid/api/media/public/${postId}`, owner_account_id: accountId }, true);
    assert.equal(safe.mediaUrl, `https://example.invalid/api/media/private/${postId}`);
    assert.equal(safe.mediaRequiresAuth, true);
    assert.doesNotMatch(JSON.stringify(safe), new RegExp(accountId));
});
