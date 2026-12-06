"use strict";

// Offline only. No dotenv, database client, server, or network. Route modules
// execute in a VM with an explicit dependency allowlist and mocked DB boundary.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const policy = require("../services/contentBlockPolicy");
const identity = require("../services/postIdentity");
const { getOrCreateAnonymousAlias } = require("../services/anonymousAlias");
const { assertPostMediaIdentity } = require("../services/postMediaIdentity");
const viewer = "11111111-1111-4111-8111-111111111111";
const target = "22222222-2222-4222-8222-222222222222";
const content = "33333333-3333-4333-8333-333333333333";
const root = path.resolve(__dirname, "..");
function source(relative) {
    let current = root;
    for (const component of relative.split("/")) {
        assert.ok(component !== ".." && component !== ".");
        current = path.join(current, component);
        assert.equal(fs.lstatSync(current).isSymbolicLink(), false);
    }
    return fs.readFileSync(current, "utf8");
}
function response() {
    return { code: 200, headers: {}, set(k,v) { this.headers[k]=v; }, vary(v) { this.headers.Vary=v; },
        status(v) { this.code=v; return this; }, json(v) { this.body=v; return this; } };
}
function blockRoutes(pool) {
    const chains = new Map();
    const router = {};
    for (const method of ["post", "delete"]) router[method] = (url,...chain) => chains.set(method, chain);
    const deps = { express: { Router: () => router }, "../db": pool,
        "../services/safeErrorLog": { logError() {} },
        "../services/accountWriterTransaction": async (pool, ids, work) => { const client=await pool.connect(); try { return await work(client); } finally { client.release?.(); } },
        "../middleware/auth": (req,res,next) => next(), "../services/contentBlockPolicy": policy };
    vm.runInNewContext(source("routes/blocks.js"), {
        module: { exports: {} }, console: { error() {} },
        require(name) { assert.ok(Object.hasOwn(deps,name), `Unexpected dependency ${name}`); return deps[name]; }
    });
    return async (method, body) => {
        const req = { body, user: { id: viewer } };
        const res = response();
        const chain = chains.get(method);
        async function invoke(index) {
            if (index < chain.length) return chain[index](req,res,() => invoke(index+1));
        }
        await invoke(0);
        return res;
    };
}

test("anonymous content block/unblock never observes or changes candidate named-account relationships", async () => {
    for (const sameOwner of [false,true]) for (const alreadyBlocked of [false,true]) {
        const state = { sameOwner, alreadyBlocked, following: true, followerCount: 7, pending: true };
        const before = JSON.stringify(state);
        let databaseCalls = 0;
        const invoke = blockRoutes({ async connect() { databaseCalls++; throw Error("Content must not reach DB"); } });
        for (const method of ["post","delete","post","delete"]) {
            for (const reference of ["postId","commentId"]) {
                const res = await invoke(method, { [reference]: content });
                assert.equal(res.code,503);
                assert.deepEqual(res.body,{success:false,error:"Content-scoped blocking is unavailable"});
                assert.equal(Object.hasOwn(res.body,"alreadyBlocked"),false);
                assert.equal(Object.hasOwn(res.body,"removed"),false);
                assert.equal(Object.hasOwn(res.body,"accountId"),false);
            }
        }
        assert.equal(databaseCalls,0);
        assert.equal(JSON.stringify(state),before);
    }
});

test("self, missing, expired and private content guesses have the same no-query response", async () => {
    const invoke = blockRoutes({ async connect() { throw Error("Unexpected DB lookup"); } });
    const observations = [];
    for (const id of [viewer,target,content]) {
        for (const method of ["post","delete"]) {
            const res = await invoke(method,{postId:id});
            observations.push(JSON.stringify({code:res.code,body:res.body}));
        }
    }
    assert.equal(new Set(observations).size,1);
});

test("mixed content/account references cannot bypass the privacy boundary", async () => {
    const invoke = blockRoutes({ async connect() { throw Error("Unexpected DB lookup"); } });
    for (const body of [null,[],{}, {accountId:target,postId:content}, {accountId:target,commentId:null},
        {postId:content,extra:true}, {postId:"not-a-uuid"}, {postId:{toString:()=>content}}]) {
        for (const method of ["post","delete"]) assert.equal((await invoke(method,body)).code,400);
    }
});

test("normal profile blocking retains account block and follow/request removal", async () => {
    const calls=[];
    const client={ release() {}, async query(sql,values) {
        calls.push({sql,values});
        if (/SELECT id, account_type FROM accounts/.test(sql)) return {rowCount:1,rows:[{id:target,account_type:"normal"}]};
        return {rowCount:1,rows:[]};
    } };
    const invoke=blockRoutes({connect:async()=>client});
    const res=await invoke("post",{accountId:target});
    assert.equal(res.code,200);
    assert.equal(res.body.blocked,true);
    assert.equal(res.body.alreadyBlocked,false);
    assert.ok(calls.some(c=>/INSERT INTO blocks/.test(c.sql)));
    assert.ok(calls.some(c=>/DELETE FROM follows/.test(c.sql)));
    assert.ok(calls.some(c=>/DELETE FROM follow_requests/.test(c.sql)));
    const unblocked=await invoke("delete",{accountId:target});
    assert.equal(unblocked.body.removed,true);
});

test("cleared alias reference with surviving history cannot serialize as normal", () => {
    const row={account_type:"normal",anonymous_alias_id:null,anonymous_context_exists:true,
        username:"must-not-leak",display_name:"must-not-leak"};
    assert.equal(identity.publicAuthor(row),null);
    assert.deepEqual(identity.publicAuthor({...row,anonymous_alias_id:content,public_alias:"anon_1234abcd"}),
        {type:"anonymous",alias:"anon_1234abcd"});
    assert.doesNotMatch(identity.readablePostIdentitySQL,/account_type = 'normal'/);
});

test("invalid and legacy aliases are quarantined, not regenerated or exposed", async () => {
    for (const alias of [null,"legacy-name","anon_1234abcd extra","anon_1234abcd\n",123]) {
        let calls=0;
        const db={async query(){calls++;return {rowCount:1,rows:[{id:content,public_alias:alias}]};}};
        await assert.rejects(getOrCreateAnonymousAlias(db,viewer,content),/ANONYMOUS_IDENTITY_UNAVAILABLE/);
        assert.equal(calls,1);
        assert.equal(identity.publicAuthor({account_type:"normal",anonymous_alias_id:content,public_alias:alias}),null);
    }
});

test("media reuse checks retain historical anonymous classification after alias-reference clearing", async () => {
    const calls=[];
    const db={async query(sql,values){calls.push({sql,values});return {rowCount:1,rows:[{id:content}]};}};
    await assert.rejects(assertPostMediaIdentity(db,content,target,false,viewer),{code:"POST_MEDIA_IDENTITY_CONFLICT"});
    assert.match(calls[1].sql,/history_alias.context_id = p.id/);
    assert.match(calls[1].sql,/owner.account_type = 'anonymous'/);
    assert.doesNotMatch(calls[1].sql,/p.deleted_at IS NULL|p.expires_at/);
});

test("all changed JavaScript parses without loading the backend",()=>{
    for(const file of ["routes/blocks.js","routes/posts.js","routes/profiles.js","routes/search.js",
        "routes/saved.js","routes/comments.js","routes/notifications.js","services/contentBlockPolicy.js",
        "services/postIdentity.js","services/postMediaIdentity.js","services/anonymousAlias.js",
        "services/mediaPlaybackReference.js"]) new vm.Script(source(file),{filename:file});
});
