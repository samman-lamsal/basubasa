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
const { transitionReadiness, REQUIRED_CHECKS } = require("../services/identityTransition");
const { classifyHistoricalIdentity } = require("../services/historicalIdentityEvidence");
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
function simulatedIdentity(ready) {
    const module = { exports: {} };
    vm.runInNewContext(source("services/postIdentity.js"), { module, require(name) {
        assert.equal(name, "./identitySchemaReadiness");
        return { IDENTITY_SCHEMA_READY: ready, identityPolicy: () => schema.identityPolicy(ready) };
    } });
    return module.exports;
}
function routes(file, db, ready) {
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
        "../db": db, "../services/postIdentity": simulatedIdentity(ready),
        "../services/postOptions": require("../services/postOptions"),
        "../services/mediaPublicUrl": forbidden,
        "../services/mediaPlaybackReference": { postMediaFields: () => ({mediaId:null,mediaUrl:null}), reelMediaFields: forbidden },
        "../services/anonymousAlias": { getOrCreateAnonymousAlias: async () => ({id:aliasId,publicAlias:"anon_1234abcd"}) },
        "../services/readCapability": { signedRead: async () => ({ outcome: "ok", decision: "allow", rows: [] }) },
        "../services/commentMutationProof": {signedMutation: forbidden},
        "../middleware/requireSessionBoundMutation": forbidden,
        "../services/createComment": forbidden,
        "../services/createCommentV2": forbidden,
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

test("transition evidence cannot activate runtime or mixed-mode; every prerequisite is required", () => {
    assert.equal(schema.IDENTITY_SCHEMA_READY,false);
    assert.equal(transitionReadiness(null).readyForCutoverReview,false);
    const evidence={version:"batch1-identity-v1",sourceSHA256:"a".repeat(64),schemaSHA256:"b".repeat(64),
        classificationSHA256:"c".repeat(64),checks:Object.fromEntries(REQUIRED_CHECKS.map(k=>[k,true]))};
    assert.equal(transitionReadiness(evidence).readyForCutoverReview,true);
    for (const key of REQUIRED_CHECKS) {
        assert.equal(transitionReadiness({...evidence,checks:{...evidence.checks,[key]:false}}).readyForCutoverReview,false,key);
    }
    assert.equal(transitionReadiness(evidence).mixedModeAllowed,false);
    assert.equal(schema.IDENTITY_SCHEMA_READY,false);
});

test("historical normal classification needs a bound reviewed creation attestation", () => {
    for (const kind of ["post","comment","notification"]) {
        const r={kind,id,accountId:actor,contextId:id,accountType:"normal",aliasId:null};
        assert.equal(classifyHistoricalIdentity(r).mode,null);
        const e={kind,recordId:id,accountId:actor,contextId:id,mode:"normal",
            evidenceType:"creation-identity-attestation",sourceSHA256:"a".repeat(64),reviewReference:"synthetic-review"};
        assert.equal(classifyHistoricalIdentity(r,[e]).mode,"normal");
        assert.equal(classifyHistoricalIdentity(r,[{...e,accountId:owner}]).mode,null);
        assert.equal(classifyHistoricalIdentity(r,[e,e]).mode,null);
        assert.equal(classifyHistoricalIdentity({...r,anonymousHistory:true},[e]).mode,null);
        assert.equal(classifyHistoricalIdentity({...r,mode:"anonymous"},[e]).mode,null);
    }
});

test("historical anonymous evidence requires a valid owner and context and never repairs corrupt aliases", () => {
    const r={kind:"post",id,accountId:actor,contextId:id,accountType:"normal",aliasId,
        alias:{id:aliasId,accountId:actor,contextId:id,publicAlias:"anon_1234abcd"}};
    assert.equal(classifyHistoricalIdentity(r).mode,"anonymous");
    for (const alias of [null,{...r.alias,accountId:owner},{...r.alias,contextId:owner},{...r.alias,publicAlias:"legacy-name"},
        {...r.alias,publicAlias:"anon_1234abcd\n"},{...r.alias,publicAlias:["anon_1234abcd"]}]) {
        assert.equal(classifyHistoricalIdentity({...r,alias}).mode,null);
    }
});

test("identity insert SQL is gated and rejects modes and column injection", () => {
    for (const ready of [false,true]) {
        const identity=simulatedIdentity(ready);
        for (const kind of ["post","comment","notification"]) {
            const result=identity.identityInsert(kind,"normal");
            assert.equal(Boolean(result.column),ready);
            assert.equal(Boolean(result.value),ready);
        }
        assert.throws(()=>identity.identityInsert("post; DROP TABLE posts","normal"));
        assert.throws(()=>identity.identityInsert("post","normal');--"));
        assert.throws(()=>identity.freshActorMode("anonymous",null));
        assert.throws(()=>identity.freshActorMode("normal",aliasId));
        assert.equal(identity.freshActorMode("normal",aliasId,true),"anonymous");
    }
});

test("simulated ready normal Post writer persists explicit mode; Comment V1 remains delegated", async () => {
    // Post's legacy direct INSERT is exercised in a VM; this does NOT enable readiness.
    const db=mockDatabase(); const res=response();
    await routes("routes/posts.js",db,true).get("post /")(request(),res);
    assert.equal(res.code,201);
    const insert=db.calls.find(q=>q.sql.includes("INSERT INTO posts"));
    assert.ok(insert);
    assert.match(insert.sql,/posting_mode/);
    assert.match(insert.sql,/'normal'/);
    assert.equal(res.body.post.author.type,"normal");
    assert.equal(db.calls.at(-1).sql,"COMMIT");
    assert.equal(db.released,true);
    // The Comment route delegates creation to V1, which is still anonymous-only.
    // Never invent direct INSERT behavior or claim named Comment readiness here.
    assert.match(source("routes/comments.js"),/require\(["']\.\.\/services\/createComment["']\)/);
    assert.match(source("services/createComment.js"),/basubasa_comment_create_v1/);
});

test("normal creation remains unavailable before schema verification; mixed mode is always disabled", async () => {
    for (const ready of [false,true]) {
        const db=mockDatabase(); const res=response(); const req=request(); req.body.postingMode="anonymous";
        await routes("routes/posts.js",db,ready).get("post /")(req,res);
        assert.equal(res.code,503); assert.equal(db.calls.length,0);
    }
    // Disabled readiness prevents normal Post creation before any DB query.
    // Comments use a separately gated signed V1 database routine, not the old
    // direct Comment writer. Their name-mode acceptance is NOT simulated here.
    const db=mockDatabase(); const res=response();
    await routes("routes/posts.js",db,false).get("post /")(request(),res);
    assert.equal(res.code,503);
    assert.equal(db.calls.length,0);
    assert.match(source("services/createComment.js"),/value\.alias/);
    assert.doesNotMatch(source("services/createComment.js"),/basubasa_comment_create_v2/);
});

test("both follow notification writers persist named identity without changing relationships", async () => {
    for (const route of ["post /:accountId","post /requests/:requesterId/accept"]) {
        const db=mockDatabase(); const res=response();
        await routes("routes/follows.js",db,true).get(route)(request(),res);
        assert.equal(res.code,200,route);
        const insert=db.calls.find(q=>/INSERT INTO notifications/.test(q.sql));
        assert.ok(insert, `Expected follow notification INSERT for ${route}`);
        assert.match(insert.sql,/actor_mode/); assert.match(insert.sql,/'normal'/);
        assert.equal(db.calls.some(q=>/INSERT INTO follows/.test(q.sql)),true);
        assert.equal(db.calls.at(-1).sql,"COMMIT");
    }
});

test("post and Reel reactions persist actor identity and roll back notification failures", async () => {
    for (const [file,route] of [["routes/reactions.js","post /"],["routes/reels.js","put /:reelId/reaction"]]) {
        for (const failure of [false,true]) {
            const db=mockDatabase(failure); const res=response();
            await routes(file,db,true).get(route)(request(),res);
            assert.equal(res.code,failure ? 500 : 200,file);
            assert.match(db.calls.find(q=>/INSERT INTO notifications/.test(q.sql)).sql,/actor_mode/);
            assert.ok(db.calls.some(q=>q.sql==="BEGIN"));
            assert.equal(db.calls.at(-1).sql,failure ? "ROLLBACK" : "COMMIT");
            assert.equal(db.released,true);
        }
    }
});

test("Reel comments preserve their response and persist notification actor mode", async () => {
    for (const type of ["normal","anonymous"]) {
        const db=mockDatabase(); const res=response();
        await routes("routes/reels.js",db,true).get("post /:reelId/comments")(request(type),res);
        assert.equal(res.code,201);
        const insert=db.calls.find(q=>/INSERT INTO notifications/.test(q.sql));
        assert.match(insert.sql,/actor_mode/);
        assert.ok(insert.sql.includes(`'${type}'`));
        assert.equal(db.calls.at(-1).sql,"COMMIT");
    }
});

test("verified normal history is visible but contradictory identity stays quarantined", () => {
    const identity=simulatedIdentity(true);
    assert.equal(identity.publicAuthor({identity_mode:"normal",account_type:"normal",username:"named"}).username,"named");
    assert.equal(identity.publicAuthor({account_type:"normal",username:"named"}),null);
    // The Post's explicit classified mode takes precedence over an unrelated
    // anonymous Comment alias in the same context, but never over its OWN alias.
    assert.equal(identity.publicAuthor({identity_mode:"normal",account_type:"normal",anonymous_context_exists:true})?.type,"normal");
    assert.equal(identity.publicAuthor({identity_mode:"normal",account_type:"normal",anonymous_alias_id:aliasId,anonymous_context_exists:true}),null);
    assert.equal(identity.publicAuthor({account_type:"normal",anonymous_context_exists:true,username:"must-not-leak"}),null);
    assert.equal(simulatedIdentity(false).publicAuthor({identity_mode:"normal",account_type:"normal",anonymous_context_exists:true}),null);
    assert.match(identity.readableNotificationIdentitySQL,/n.actor_mode = 'normal'/);
});

test("ready notification reads do not relabel corrupted named-action actors", async () => {
    const db={async query(){return {rowCount:2,rows:[
        {id,actor_account_id:actor,type:"follow",identity_mode:"anonymous",account_type:"normal",username:"must-not-leak"},
        {id:owner,actor_account_id:owner,type:"follow",identity_mode:"normal",account_type:"normal",username:"named"}
    ]};}};
    const res=response();
    await routes("routes/notifications.js",db,true).get("get /")(request(),res);
    assert.equal(res.code,200);
    assert.equal(res.body.notifications.length,1);
    assert.doesNotMatch(JSON.stringify(res.body),/must-not-leak/);
});

test("compatibility source parses without importing application dependencies", () => {
    for (const file of ["routes/posts.js","routes/comments.js","routes/reactions.js","routes/follows.js","routes/reels.js",
        "routes/notifications.js","services/postIdentity.js","services/identityTransition.js","services/historicalIdentityEvidence.js"]) {
        new vm.Script(source(file),{filename:file});
    }
});
