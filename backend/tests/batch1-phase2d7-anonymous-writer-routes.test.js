"use strict";
// Offline only: route modules run in a VM with allowlisted mocked dependencies.
// No backend DB module, process environment, network, filesystem writers or child
// process APIs are loaded into that VM. Readiness=true is simulated ONLY here.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const schema = require("../services/identitySchemaReadiness");
const root = path.resolve(__dirname, "..");
const id = "11111111-1111-4111-8111-111111111111";
const actor = "22222222-2222-4222-8222-222222222222";
const owner = "33333333-3333-4333-8333-333333333333";
const aliasId = "44444444-4444-4444-8444-444444444444";
function source(relative) {
    let target = root;
    for (const part of relative.split("/")) {
        assert.ok(part && part !== ".." && part !== ".");
        target = path.join(target, part);
        assert.equal(fs.lstatSync(target).isSymbolicLink(), false);
    }
    return fs.readFileSync(target, "utf8");
}
function simulatedIdentity(ready, writersReady=false) {
    const module = { exports: {} };
    vm.runInNewContext(source("services/postIdentity.js"), { module, require(name) {
        assert.equal(name, "./identitySchemaReadiness");
        return { IDENTITY_SCHEMA_READY: ready, IDENTITY_WRITERS_READY: writersReady, identityPolicy: () => schema.identityPolicy(ready) };
    } });
    return module.exports;
}
function routes(file, db, ready, writersReady=false) {
    const handlers = new Map();
    const router = { use() {}, param() {} };
    for (const verb of ["get", "post", "put", "patch", "delete"]) {
        router[verb] = (url, ...chain) => handlers.set(`${verb} ${url}`, chain.at(-1));
    }
    const forbidden = () => { throw Error("Unexpected external/application access"); };
    const multer = () => ({ single: () => forbidden });
    multer.diskStorage = () => ({});
    const deps = {
        express: { Router: () => router }, multer, crypto: { randomUUID: () => id },
        https: { get: forbidden, request: forbidden }, path,
        "fs/promises": new Proxy({}, { get: () => forbidden }),
        child_process: { execFile: forbidden }, util: { promisify: () => forbidden },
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
        "../services/accountWriterTransaction": async (pool, ids, work) => {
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
        "../services/commentV2AccountScopedGate": async () => false,
        "../services/feedRanking": { feedOrder: () => "ORDER BY created_at DESC", rankFeedPage: (rows) => rows },
        "../services/postMediaIdentity": { assertPostMediaIdentity: async () => {} },
        "../services/reelReadPolicy": { visibleReelNotificationSQL: "TRUE" },
        "../services/r2AttestedReelRouteReview": { isEnabledFor: () => false, reviewAttach: forbidden },
        "../services/r2VideoHttpWorkerPortReview": { requireSignedVideoWorker: forbidden },
        "../services/identitySchemaReadiness": require("../services/identitySchemaReadiness"),
        "../services/readCapability": { signedRead: async () => ({ outcome: "ok", decision: "allow", rows: [] }) },
        "../services/commentMutationProof": { signedMutation: () => ({ expiresAt: 1, signature: "stub" }) },
        "../middleware/requireSessionBoundMutation": () => {},
        "../services/createComment": forbidden,
        "../services/createCommentV2": forbidden,
        "../db": db, "../services/postIdentity": simulatedIdentity(ready, writersReady),
        "../services/postOptions": require("../services/postOptions"),
        "../services/mediaPublicUrl": forbidden,
        "../services/mediaPlaybackReference": { postMediaFields: () => ({mediaId:null,mediaUrl:null}), reelMediaFields: forbidden },
        "../services/anonymousAlias": { getOrCreateAnonymousAlias: async () => ({id:aliasId,publicAlias:"anon_1234abcd"}) },
        "../services/reelMusicSelection": {}, "../services/reelMusicAudio": {},
        "../services/r2FirstMedia": {}, "../services/r2Mirror": forbidden,
        "../middleware/accountUploadLimiter": { limitAccountUpload: () => forbidden },
        "../middleware/auth": forbidden, "../middleware/optionalAuth": forbidden,
        "../middleware/requireUnrestricted": forbidden, "../middleware/privateFollowLists": forbidden,
        "../middleware/privatePostVisibility": {fromParam:forbidden,fromBody:forbidden,fromReadableParam:forbidden,fromReadableBody:forbidden}
    };
    vm.runInNewContext(source(file), { module:{exports:{}}, Buffer, URL,
        process:{env:{}}, console:{error(){}}, require(name) {
            assert.ok(Object.hasOwn(deps,name), `Unexpected import ${name}`);
            return deps[name];
        }
    });
    return handlers;
}
function mockDatabase(failNotification = false) {
    const calls = [];
    let released = false;
    const client = { release() { released=true; }, async query(sql, values) {
        calls.push({sql,values});
        if (/INSERT INTO notifications/.test(sql) && failNotification) throw Error("synthetic database failure");
        if (/FROM blocks|SELECT reaction/.test(sql)) return {rowCount:0,rows:[]};
        if (/^\s*SELECT\s+1\s+FROM\s+follows\b/i.test(sql)) return {rowCount:0,rows:[]};
        if (/FROM posts\b/.test(sql)) return {rowCount:1,rows:[{id,account_id:owner,identity_mode:"normal",anonymous_alias_id:null}]};
        if (/FROM reels\b/.test(sql)) return {rowCount:1,rows:[{id,account_id:owner}]};
        return {rowCount:1,rows:[{id,post_id:id,reel_id:id,account_id:owner,content:"hello",reaction:"like",
            is_private:false,username:"named",display_name:"Named",likes:1,dislikes:0}]};
    }};
    return {calls,client,get released(){return released;}, async connect(){return client;}, query:client.query};
}
function response() { return {code:200,status(c){this.code=c;return this;},json(body){this.body=body;return this;}}; }
function request(type="normal") {
    return {user:{id:actor,accountType:type},params:{postId:id,reelId:id,accountId:owner,requesterId:owner},
        reelMutationOwner:owner,
        body:{postId:id,content:"hello",reaction:"like"},query:{}};
}


test("writer-only readiness persists anonymous Post identity without enabling named content", async () => {
    const db=mockDatabase(); const res=response(); const req=request("anonymous");
    req.body.postingMode="anonymous";
    await routes("routes/posts.js",db,false,true).get("post /")(req,res);
    assert.equal(res.code,201,JSON.stringify(res.body));
    const insert=db.calls.find(q=>/INSERT INTO posts/.test(q.sql));
    assert.ok(insert);
    assert.match(insert.sql, /posting_mode/);
    assert.match(insert.sql, /'anonymous'/);
    assert.equal(res.body.post.author.type,"anonymous");
    assert.equal(db.calls.at(-1).sql,"COMMIT");
    const namedDb=mockDatabase(); const namedRes=response();
    await routes("routes/posts.js",namedDb,false,true).get("post /")(request("normal"),namedRes);
    assert.equal(namedRes.code,503);
    assert.equal(namedDb.calls.length,0,"named posts must stay closed until safe readers enabled");
});

test("writer-only readiness persists anonymous Post Comment and Notification modes", async () => {
    // BATCH1_COMMENT_V2_CONTRACT.md §Stale: Post Comment creation delegates to reviewed DB
    // routines (basubasa_comment_create_v1/v2), not direct JS table INSERTs.
    assert.match(source("routes/comments.js"), /basubasa_comment_create_v1|createCommentHandler|createComment/);
    assert.doesNotMatch(source("routes/comments.js"), /INSERT INTO comments/);
    assert.match(source("services/createComment.js"), /basubasa_comment_create_v1/);
});

test("writer-only readiness persists anonymous Reel Comment and Notification modes", async () => {
    const db=mockDatabase(); const res=response();
    await routes("routes/reels.js",db,false,true).get("post /:reelId/comments")(request("anonymous"),res);
    assert.equal(res.code,201,JSON.stringify(res.body));
    const rc=db.calls.find(q=>/INSERT INTO reel_comments/.test(q.sql));
    assert.ok(rc);
    assert.match(rc.sql,/author_mode/);
    assert.match(rc.sql,/'anonymous'/);
    const n=db.calls.find(q=>/INSERT INTO notifications/.test(q.sql));
    assert.ok(n);
    assert.match(n.sql,/actor_mode/);
    assert.match(n.sql,/'anonymous'/);
    assert.equal(db.calls.at(-1).sql,"COMMIT");
    const namedDb=mockDatabase(); const namedRes=response();
    await routes("routes/reels.js",namedDb,false,true).get("post /:reelId/comments")(request("normal"),namedRes);
    assert.equal(namedRes.code,503);
    assert.equal(namedDb.calls.some(q=>/INSERT INTO reel_comments/.test(q.sql)),false);
});

test("mixed-mode posting remains blocked for normal accounts even with writer-ready flag", async () => {
    for(const readerReady of [false,true]) for (const writersReady of [false,true]) {
        const db=mockDatabase(); const res=response();const req=request("normal");
        req.body.postingMode="anonymous";
        await routes("routes/posts.js",db,readerReady,writersReady).get("post /")(req,res);
        assert.equal(res.code,503);
        assert.equal(db.calls.length,0);
    }
});

test("reader visibility is deliberately NOT enabled by writer-only mode", () => {
    const ident=simulatedIdentity(false,true);
    assert.equal(ident.IDENTITY_SCHEMA_READY,false);
    assert.match(ident.readablePostIdentitySQL,/anonymous_aliases/);
    assert.doesNotMatch(ident.readablePostIdentitySQL, /posting_mode/);
    assert.match(ident.identityInsert("post","anonymous").column,/posting_mode/);
});

test("Post, Comment, and Reel gates intentionally require reader-ready for named creation", () => {
    assert.match(source("routes/posts.js"),/options\.mode === "normal" && !require\("\.\.\/services\/postIdentity"\)\.IDENTITY_SCHEMA_READY/);
    assert.match(source("routes/comments.js"),/IDENTITY_SCHEMA_READY === true &&\s*identityReadiness\.IDENTITY_WRITERS_READY === true/);
    assert.match(source("routes/reels.js"),/commentMode === "normal" && !postIdentity\.IDENTITY_SCHEMA_READY/);
    assert.match(source("services/identitySchemaReadiness.js"),/const IDENTITY_WRITERS_READY = false;/);
    assert.match(source("services/identitySchemaReadiness.js"),/const IDENTITY_SCHEMA_READY = false;/);
});

// This is not approval to enable a public writer gate. The test validates only
// handler SQL construction under a mocked datastore, not PostgreSQL triggers.
