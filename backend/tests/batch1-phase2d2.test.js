"use strict";
// Fully offline VM tests: no DB driver, filesystem writes, network or app startup.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const root = path.resolve(__dirname, "..");
const postId = "11111111-1111-4111-8111-111111111111";
const actorId = "22222222-2222-4222-8222-222222222222";
const ownerId = "33333333-3333-4333-8333-333333333333";
const aliasId = "44444444-4444-4444-8444-444444444444";
const source = rel => fs.readFileSync(path.join(root, rel), "utf8");
function load(file, deps) {
  const mod = { exports: {} };
  vm.runInNewContext(source(file), {
    module: mod, exports: mod.exports,
    process: { env: {} }, console: { error() {} },
    require(name) {
      assert.ok(Object.hasOwn(deps,name), `Unexpected external dependency: ${name}`);
      return deps[name];
    }
  }, { filename: file });
  return mod.exports;
}
const schema = load("services/identitySchemaReadiness.js", {});
function identity(ready) {
  return load("services/postIdentity.js", {
    "./identitySchemaReadiness": {
      IDENTITY_SCHEMA_READY: ready,
      identityPolicy: () => schema.identityPolicy(ready)
    }
  });
}
function reelHandler(ready, db) {
  const handlers = new Map();
  const router = { use() {}, param() {} };
  for (const verb of ["get", "post", "put", "patch", "delete"]) {
    router[verb] = (url, ...chain) => handlers.set(`${verb} ${url}`, chain.at(-1));
  }
  const blocked = () => { throw Error("Blocked external API call"); };
  const multer = () => ({ single: () => blocked });
  multer.diskStorage = () => ({});
  const deps = {
    express: { Router: () => router }, multer,
    crypto: { randomUUID: () => postId },
    https: { get: blocked, request: blocked }, path,
    "fs/promises": new Proxy({}, { get: () => blocked }),
    child_process: { execFile: blocked },
    util: { promisify: () => blocked },
    "../services/safeErrorLog": { logError() {} },
    "../services/publicFailure": { gifFailure: () => ({ status: 500, message: "failure" }) },
    "../services/createRequestTransaction": {
      prepare: () => ({ key: "018f0000-0000-7000-8000-000000000000", operation: "reel_comment_create", payloadHash: "a".repeat(64) }),
      run: async (pool, ids, work) => {
        const client = typeof pool.connect === "function" ? await pool.connect() : pool;
        try {
          await client.query("BEGIN");
          const result = await work(client);
          await client.query("COMMIT");
          return result;
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release?.();
        }
      },
      respondError: () => false
    },
    "../services/accountWriterTransaction": async (pool, ids, work) => {
      const client = typeof pool.connect === "function" ? await pool.connect() : pool;
      try { return await work(client); } finally { client.release?.(); }
    },
    "../services/reelReadPolicy": {
      eligibleReelSQL: "TRUE",
      authorizedReelReadSQL: "SELECT r.account_id FROM reels r",
      publicReelAuthor: () => ({ type: "normal" })
    },
    "../services/feedRanking": { feedOrder: () => "ORDER BY created_at DESC", rankFeedPage: rows => rows },
    "../services/r2AttestedReelRouteReview": { isEnabledFor: () => false, reviewAttach: blocked },
    "../services/r2VideoHttpWorkerPortReview": { requireSignedVideoWorker: blocked },
    "../db": db, "../services/postIdentity": identity(ready),
    "../services/reelMusicSelection": {},
    "../services/reelMusicAudio": {},
    "../services/r2FirstMedia": {},
    "../services/mediaPublicUrl": blocked,
    "../services/mediaPlaybackReference": { reelMediaFields: blocked },
    "../services/r2Mirror": blocked,
    "../services/anonymousAlias": { getOrCreateAnonymousAlias: async () => ({ id: aliasId, publicAlias: "anon_1234abcd" }) },
    "../middleware/accountUploadLimiter": { limitAccountUpload: () => blocked },
    "../middleware/auth": blocked,
    "../middleware/requireUnrestricted": blocked,
    "../middleware/optionalAuth": blocked
  };
  vm.runInNewContext(source("routes/reels.js"), {
    module: {exports:{}}, Buffer, URL,
    process:{env:{}}, console:{error(){}}, require(name){
      assert.ok(Object.hasOwn(deps,name), `Unexpected Reel dependency: ${name}`);
      return deps[name];
    }
  }, {filename:"routes/reels.js"});
  return handlers.get("post /:reelId/comments");
}
function mockDB(failNotification=false) {
  const calls=[];let released=false;
  const client={release(){released=true;},async query(sql,values){
    calls.push({sql,values});
    if (/INSERT INTO notifications/.test(sql) && failNotification) throw Error("Synthetic notification error");
    if (/FROM blocks/.test(sql)) return {rowCount:0,rows:[]};
    if (/FROM reels\b/.test(sql)) return {rowCount:1,rows:[{id:postId,account_id:ownerId}]};
    return {rowCount:1,rows:[{id:postId,reel_id:postId,account_id:actorId,content:"sample",username:"normal",display_name:"Normal"}]};
  }};
  return {calls,get released(){return released;}, async connect(){return client;}};
}
function response(){return {statusCode:200,status(code){this.statusCode=code;return this;},json(body){this.body=body;return this;}};}
function request(type){return {params:{reelId:postId},body:{content:"sample"},user:{id:actorId,accountType:type},reelMutationOwner:ownerId};}

test("Reel comment writers persist explicit normal/anonymous mode and notifications after simulated readiness",async()=>{
  for (const mode of ["normal","anonymous"]) {
    const db=mockDB(); const res=response();
    await reelHandler(true,db)(request(mode),res);
     assert.equal(res.statusCode,201,JSON.stringify({body:res.body,calls:db.calls}));
    const comment=db.calls.find(c=>/INSERT INTO reel_comments/.test(c.sql));
    assert.ok(comment);assert.match(comment.sql,/gif_preview_url, author_mode/);
    assert.ok(comment.sql.includes(`'${mode}'`));
    const notice=db.calls.find(c=>/INSERT INTO notifications/.test(c.sql));
    assert.ok(notice);assert.match(notice.sql,/actor_mode/);
    assert.ok(notice.sql.includes(`'${mode}'`));
    assert.equal(db.calls.at(-1).sql,"COMMIT"); assert.equal(db.released,true);
  }
});

test("Closed readiness rejects new named Reel comments, without inserting",async()=>{
  const db=mockDB();const res=response();
  await reelHandler(false,db)(request("normal"),res);
  assert.equal(res.statusCode,503);
  assert.equal(db.calls.some(c=>/INSERT INTO reel_comments|INSERT INTO notifications/.test(c.sql)),false);
  assert.equal(db.calls.at(-1).sql,"ROLLBACK"); assert.equal(db.released,true);
});

test("Under closed readiness existing anonymous Reel path still uses alias-only legacy SQL",async()=>{
  const db=mockDB();const res=response();
  await reelHandler(false,db)(request("anonymous"),res);
  assert.equal(res.statusCode,201);
  const comment=db.calls.find(c=>/INSERT INTO reel_comments/.test(c.sql));
  assert.ok(comment);assert.doesNotMatch(comment.sql,/author_mode/);
  assert.equal(db.calls.at(-1).sql,"COMMIT");
});

test("Notification INSERT failure rolls back new Reel Comment and actor identity atomically",async()=>{
  const db=mockDB(true);const res=response();
  await reelHandler(true,db)(request("anonymous"),res);
  assert.equal(res.statusCode,500);
  assert.equal(db.calls.some(c=>/INSERT INTO reel_comments/.test(c.sql)),true);
  assert.equal(db.calls.at(-1).sql,"ROLLBACK");
  assert.equal(db.released,true);
});

function deletionDb(retained){
  const calls=[]; let released=false;
  const client={release(){released=true;},async query(sql,values){
    calls.push({sql,values});
    if (/^\s*SELECT id FROM accounts/.test(sql))return {rowCount:1,rows:[{id:actorId}]};
    if (/FROM media_assets WHERE owner_account_id=/.test(sql))return {rowCount:0,rows:[]};
     if (/WITH RECURSIVE/.test(sql))return {rowCount:1,rows:[{blocked:false}]};
     if (/AS blocked/.test(sql))return {rowCount:1,rows:[{blocked: /FROM notifications n/.test(sql) ? retained : false}]};
    if (/DELETE FROM accounts/.test(sql))return {rowCount:1,rows:[{id:actorId}]};
    return {rowCount:0,rows:[]};
  }};
  return {calls,get released(){return released;},async connect(){return client;}};
}
function deletionWorker(){
  return load("services/accountDeletionSafe.js",{
    "./mediaCleanupStorage":{validateCleanupTarget(){throw Error("No media expected in this fixture");}},
    "./commentV2CoordinationGate": async () => {}
  }).deleteOne;
}
test("Independent authored notifications defer deletion and roll back all changes", async()=>{
  const db=deletionDb(true);
  assert.equal(await deletionWorker()(db,actorId),"DEFERRED_AUTHORED_NOTIFICATION_RETENTION");
   const query=db.calls.find(c=>/FROM notifications n/.test(c.sql) && !/WITH RECURSIVE/.test(c.sql));
  assert.ok(query); assert.match(query.sql,/actor_account_id = \$1/);
  assert.match(query.sql,/anonymous_aliases aa/);
  assert.match(query.sql,/recipient_account_id <> \$1/);
  assert.equal(db.calls.some(c=>/DELETE FROM accounts/.test(c.sql)),false);
  assert.equal(db.calls.some(c=>c.sql==="COMMIT"),false);
  assert.equal(db.calls.at(-1).sql,"ROLLBACK");assert.equal(db.released,true);
});
test("Account deletion retains its existing successful transaction path if no notification survives",async()=>{
  const db=deletionDb(false);
  assert.equal(await deletionWorker()(db,actorId),"DELETED_QUEUED_0");
  assert.equal(db.calls.some(c=>/DELETE FROM accounts/.test(c.sql)),true);
  assert.equal(db.calls.at(-1).sql,"COMMIT");assert.equal(db.released,true);
});
test("Reel Comment enforcement is a required future cutover check, not activation",()=>{
  const transition=load("services/identityTransition.js",{});
  assert.ok(transition.REQUIRED_CHECKS.includes("reelCommentGuardVerified"));
  assert.ok(transition.REQUIRED_CHECKS.includes("reelCommentWritersPersistModes"));
  assert.equal(schema.IDENTITY_SCHEMA_READY,false);
});
