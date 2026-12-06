"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const identity = require("../services/postIdentity");
const options = require("../services/postOptions");
const root = path.resolve(__dirname, "..");
const postId = "11111111-1111-4111-8111-111111111111";
const accountId = "22222222-2222-4222-8222-222222222222";

function source(relative) {
    let target = root;
    for (const part of relative.split("/")) {
        assert.ok(part !== ".." && part !== ".");
        target = path.join(target, part);
        assert.equal(fs.lstatSync(target).isSymbolicLink(), false);
    }
    return fs.readFileSync(target, "utf8");
}
function loadRoutes(file, db) {
    const handlers = new Map();
    const router = { use() {}, param() {} };
    for (const verb of ["get", "post", "patch", "delete"]) {
        router[verb] = (url, ...chain) => handlers.set(`${verb} ${url}`, chain.at(-1));
    }
    const dependencies = {
        express: { Router: () => router }, crypto: { randomUUID: () => postId },
        "../db": db, "../services/postIdentity": identity, "../services/postOptions": options,
        "../services/identitySchemaReadiness": require("../services/identitySchemaReadiness"),
        "../services/safeErrorLog": { logError() {} },
        "../services/publicFailure": { publicFailure: () => "Request unavailable" },
        "../services/createRequestTransaction": {
            prepare: () => ({ key: "018f0000-0000-7000-8000-000000000000", operation: "read_fixture", payloadHash: "a".repeat(64) }),
            run: async (pool, ids, work) => work(pool),
            respondError: () => false
        },
        "../services/accessTokenPolicy": { isUuid: value => typeof value === "string" && value.length === 36 },
        "../services/accountWriterTransaction": async (pool, ids, work) => { const client=await pool.connect(); try { return await work(client); } finally { client.release?.(); } },
        "../services/reelReadPolicy": { visibleReelNotificationSQL: "TRUE" },
        "../services/readCapability": { signedRead: async (pool) => {
            const result = await pool.query("SELECT identity_alias.account_id FROM comments ORDER BY id LIMIT 3");
            return { outcome: "ok", decision: "allow", rows: result.rows };
        } },
        "../services/commentMutationProof": { signedMutation: () => ({ expiresAt: 1, signature: "stub" }) },
        "../middleware/requireSessionBoundMutation": () => {},
        "../services/commentV2AccountScopedGate": async () => false,
        "../services/postMediaIdentity": { assertPostMediaIdentity: async () => {} },
        "../services/feedRanking": { feedOrder: () => "ORDER BY created_at DESC", rankFeedPage: rows => rows },
        "../services/anonymousAlias": { getOrCreateAnonymousAlias: async () => ({ id: accountId, publicAlias: "anon_1234abcd" }) },
        "../services/mediaPublicUrl": () => null,
        "../services/mediaPlaybackReference": { postMediaFields: () => ({ mediaId: null, mediaUrl: null }), reelMediaFields: () => ({ mediaId: null, mediaUrl: null }) },
        "../services/createComment": async () => {},
        "../services/createCommentV2": async () => {},
        "../services/mediaPublicUrl": () => null,
        "../services/mediaPlaybackReference": { postMediaFields: () => ({ mediaId: null, mediaUrl: null }) },
        "../middleware/privateFollowLists": () => {},
        "../middleware/auth": () => {}, "../middleware/optionalAuth": () => {},
        "../middleware/requireUnrestricted": () => {},
        "../middleware/privatePostVisibility": { fromParam() {}, fromBody() {}, fromReadableParam() {}, fromReadableBody() {}, fromWritableParam() {} }
    };
    vm.runInNewContext(source(file), { module: { exports: {} }, Buffer, process: { env: {} },
        console: { error() {} }, require(name) {
            assert.ok(Object.hasOwn(dependencies, name), `Unexpected dependency: ${name}`);
            return dependencies[name];
        } });
    return handlers;
}
function response() {
    return { code: 200, headers: {},
        status(code) { this.code=code; return this; },
        set(key, value) { this.headers[key] = value; return this; },
        vary(value) { this.headers.Vary = value; return this; },
        json(body) { this.body=body; return this; } };
}
function record(alias) {
    return { id: postId, account_type: "normal", anonymous_alias_id: accountId,
        public_alias: alias, username: "must-not-leak", display_name: "must-not-leak",
        actor_account_id: accountId, post_id: postId,
        cursor_created_at: "2026-10-15T00:00:00.000000Z", cursor_saved_at: "2026-10-15T00:00:00.000000Z" };
}

test("main feed, saved list, comments and notifications omit corrupt rows without a 500", async () => {
    for (const [file, route, field] of [
        ["routes/posts.js", "get /", "posts"], ["routes/saved.js", "get /", "posts"],
        ["routes/comments.js", "get /:postId", "comments"], ["routes/notifications.js", "get /", "notifications"]
    ]) {
        let sql;
        const db={async query(query) { sql=query; return {rowCount:3,rows:[record(null),record("anon_1234abcd"),record("anon_1234abcd")]}; }};
        const handlers=loadRoutes(file,db);
        const res=response();
        await handlers.get(route)({query:{limit:2},params:{postId},user:{id:accountId}},res);
        assert.equal(res.code,200,file);
        assert.equal(res.body[field].length,1,file);
        assert.equal(res.body.pagination.hasMore,true);
        assert.ok(res.body.pagination.nextCursor);
        assert.doesNotMatch(JSON.stringify(res.body),/must-not-leak/);
        assert.ok(sql.indexOf("identity_alias.account_id") < sql.lastIndexOf("LIMIT"));
    }
});

test("search omits malformed identity without removing independent people results", async () => {
    let calls=0;
    const handlers=loadRoutes("routes/search.js",{async query(){
        calls++;
        return calls===1 ? {rowCount:0,rows:[]} : {rowCount:2,rows:[record(null),record("anon_1234abcd")]};
    }});
    const res=response();
    await handlers.get("get /")({query:{q:"example"},user:{id:accountId}},res);
    assert.equal(res.code,200);
    assert.equal(res.body.posts.length,1);
    assert.doesNotMatch(JSON.stringify(res.body),/must-not-leak/);
});

test("database errors remain errors, never successful empty feeds", async () => {
    for(const file of ["routes/posts.js","routes/saved.js","routes/search.js","routes/notifications.js"]){
        const handlers=loadRoutes(file,{async query(){throw Error("Synthetic DB failure");}});
        const res=response();
        await handlers.get("get /")({query:{q:"example"},user:{id:accountId}},res);
        assert.equal(res.code,500,file);
        assert.equal(res.body.success,false);
    }
});

test("mixed-mode creation and unpersistable normal creation stop before any DB access",async()=>{
    let calls=0;
    const handlers=loadRoutes("routes/posts.js",{async connect(){calls++;throw Error("Unexpected DB access");}});
    for(const postingMode of ["anonymous","normal"]){
        const res=response();
        await handlers.get("post /")({body:{postingMode,content:"example"},user:{id:accountId,accountType:"normal"}},res);
        assert.equal(res.code,503);
    }
    assert.equal(calls,0);
});

test("notification lists and unread counts apply the same identity eligibility",async()=>{
    const queries=[];
    const handlers=loadRoutes("routes/notifications.js",{async query(sql){queries.push(sql);return {rowCount:1,rows:[{unread:0}]};}});
    await handlers.get("get /")({query:{},user:{id:accountId}},response());
    await handlers.get("get /unread-count")({user:{id:accountId}},response());
    for(const query of queries) assert.ok(query.includes(identity.readableNotificationIdentitySQL));
});
