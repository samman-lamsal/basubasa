"use strict";
// Lab-only handler contract regression: real route and signer source, fake DB/storage.
// Does NOT establish real database roles, HTTP middleware, R2 byte attestation,
// or production acceptance. Does not require .env or network access.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");
const VALID_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SIGNING_KEY = "ab".repeat(32); // synthetic only
const BACKEND = process.env.BASUBASA_MEDIA_REVIEW_ROOT || path.resolve(__dirname, "..");
const ROUTE = path.resolve(BACKEND, "routes/mediaReview.js");
const SIGNER = path.resolve(BACKEND, "services/mediaReviewAuthorization.js");

function fromSource(file, resolve, fakeEnv) {
  const source = fs.readFileSync(file, "utf8");
  const module = { exports: {} };
  const context = { module, exports: module.exports, require: resolve,
    process: { env: fakeEnv }, console: { log(){}, error(){}, warn(){} },
    Buffer, setTimeout, clearTimeout };
  vm.runInNewContext(source, context, { filename: file, timeout: 2000 });
  return module.exports;
}

function makeHarness(options = {}) {
  const reviewer = crypto.randomUUID();
  const owner = options.selfReview ? reviewer : crypto.randomUUID();
  const sessionId = crypto.randomUUID();
  const mediaId = crypto.randomUUID();
  const objectKey = `posts/images/${mediaId}.webp`;
  const fakeEnv = {
    BASUBASA_REQUIRE_INDEPENDENT_MEDIA_REVIEW: options.noIndependentPolicy ? "0" : "1",
    BASUBASA_MEDIA_REVIEW_KEY_HEX: SIGNING_KEY
  };
  const user = Object.freeze({ id: reviewer, sessionId, authVersion: 12 });
  const signer = fromSource(SIGNER, (id) => {
    if (id === "node:crypto") return crypto;
    if (id === "./accessTokenPolicy") return { isUuid: v => typeof v === "string" && VALID_UUID.test(v) };
    throw new Error(`Unexpected signer dependency: ${id}`);
  }, fakeEnv);
  const s = {
    media: {
      id: mediaId, owner_account_id: owner, storage_provider: options.local ? "local" : "r2",
      status: "ready", deleted_at: null, owner_status: "active",
      owner_deactivated_at: null, owner_deletion_requested_at: null,
      public_delivery_status: "pending", public_delivery_approved_at: null,
      object_key: options.badBinding ? `posts/images/${crypto.randomUUID()}.webp` : objectKey,
      purpose: "post", media_type: "image", mime_type: "image/webp",
      size_bytes: 1234, attached: true
    },
    audits: [], queries: [], commits: 0, rollbacks: 0, releases: [],
    headCalls: 0, digestCalls: 0, signedCalls: 0, liveCalls: 0, logs: [],
    snapshots: [], scanGood: options.scanGood !== false, digestError: options.digestError || null,
    remoteSize: options.remoteSize ?? 1234, remoteType: options.remoteType ?? "image/webp",
    remoteError: !!options.remoteError, failAudit: !!options.failAudit,
    zeroAudit: !!options.zeroAudit, staleSession: !!options.staleSession,
    authMissing: !!options.authMissing, authDenied: !!options.authDenied,
    commitError: !!options.commitError
  };
  let snapshot = null;
  const client = {
    async query(sql, params = []) {
      const q = sql.trim();
      s.queries.push(q);
      if (q === "BEGIN") { snapshot = JSON.parse(JSON.stringify({media:s.media,audits:s.audits})); return { rows: [], rowCount:0 }; }
      if (q === "ROLLBACK") {
        s.rollbacks++;
        if (snapshot) { s.media = snapshot.media; s.audits = snapshot.audits; }
        return { rows: [], rowCount:0 };
      }
      if (q === "COMMIT") { s.commits++; if(s.commitError) throw new Error("Synthetic commit transport uncertainty"); return {rows:[],rowCount:0}; }
      if (q.startsWith("SET TRANSACTION") || q.startsWith("SET LOCAL")) return { rows:[],rowCount:0 };
      if (q.includes("public.basubasa_media_review_authorize_v1")) {
        s.signedCalls++;
        assert.equal(params.length, 2, "expected signed body + MAC");
        const [body,mac] = params;
        const expected = crypto.createHmac("sha256", Buffer.from(SIGNING_KEY,"hex")).update(body).digest("hex");
        assert.equal(mac,expected,"auth MAC must match signed payload");
        const fields = JSON.parse(body);
        assert.equal(fields[0],"basubasa-media-review-v1");
        assert.equal(fields[1],reviewer); assert.equal(fields[2],sessionId);
        assert.equal(fields[3],12); assert.equal(fields[4],mediaId);
        assert.ok(["approve","revoke","reject"].includes(fields[5]));
        assert.ok(fields[7] > Date.now()/1000 && fields[7] < Date.now()/1000 + 60);
        if (s.authMissing) return {rowCount:1,rows:[{result:{outcome:"missing"}}]};
        if (s.authDenied) return {rowCount:1,rows:[{result:{outcome:"denied"}}]};
        return {rowCount:1,rows:[{result:{outcome:"ok",ownerAccountId:owner}}]};
      }
      if (q.includes("public.basubasa_media_review_live_v1")) {
        s.liveCalls++;
        return {rowCount:1,rows:[{live:!s.staleSession}]};
      }
      if (q.startsWith("SELECT") && q.includes("FROM media_assets m")) {
        return {rowCount:1,rows:[{...s.media}]};
      }
      if (q.includes("FROM media_safety_jobs")) {
        assert.match(q,/j\.model_provider\s*=\s*'openai'/);
        assert.match(q,/j\.completed_at\s+IS NOT NULL/);
        assert.match(q,/j\.last_error_code\s+IS NULL/);
        return s.scanGood ? {rowCount:1,rows:[{content_sha256:"c".repeat(64)}]} : {rowCount:0,rows:[]};
      }
      if (q.startsWith("UPDATE media_assets m")) {
        assert.equal(params[0],mediaId);
        assert.ok(q.includes("review" ) || q.includes("public_delivery_status"));
        s.media.public_delivery_status = ({approve:"approved",revoke:"revoked",reject:"rejected"})[params[1]];
        s.media.public_delivery_approved_at = params[1]==="approve" ? new Date().toISOString() : null;
        return {rowCount:1,rows:[{public_delivery_approved_at:s.media.public_delivery_approved_at}]};
      }
      if (q.startsWith("INSERT INTO media_delivery_reviews")) {
        if(s.failAudit) throw new Error("Synthetic audit failure");
        if(s.zeroAudit) return {rowCount:0,rows:[]};
        assert.equal(params[1],mediaId); assert.equal(params[2],reviewer);
        s.audits.push({decision:params[3],note:params[4]});
        return {rowCount:1,rows:[]};
      }
      throw new Error(`Unexpected SQL: ${q.slice(0,120)}`);
    },
    release(discard) { s.releases.push(!!discard); }
  };
  const storage = {
    async headObject({kind,key}) {
      assert.equal(kind,"images"); assert.equal(key,s.media.object_key);
      s.headCalls++;
      if (s.remoteError) throw new Error("Synthetic R2 outage");
      return {ContentLength:s.remoteSize,ContentType:s.remoteType,ETag:'"synthetic-etag"'};
    }
  };
  const express = {
    Router: () => ({stack:[],post(uri,...handlers) {this.stack.push({route:{path:uri,stack:handlers.map(handle=>({handle}))}});}})
  };
  const deps = {
    "../services/safeErrorLog": {logError:(...args)=>s.logs.push(args)},
    "express":express,
    "node:crypto":crypto,
    "../db": {connect:async()=>client},
    "../services/storyReviewEligibility": {pendingStoryVideoSQL:"FALSE"},
    "../services/mutedRenditionReviewEligibility": {reviewableMutedRenditionSQL:"FALSE"},
    "../services/r2Storage": storage,
    "../services/r2ImageReviewDigest": {verifyR2ImageReviewDigest:async(input)=>{
      s.digestCalls++; assert.equal(input?.expectedSha256,"c".repeat(64));
      if(s.digestError) { const err=new Error("Synthetic digest failure");err.code=s.digestError; throw err; }
      return true;
    }},
    "../services/r2VideoReviewDigest": {verifyR2VideoReviewDigest:async()=>{throw new Error("Unexpected video digest");}},
    "../services/localMediaReviewIntegrity": async()=>{},
    "../services/reviewMediaStorageBinding": {reviewMediaStorageBinding:(media)=> {
      if (media.storage_provider!=="r2" || media.media_type!=="image" || media.mime_type!=="image/webp" ||
          media.object_key!==`posts/images/${media.id}.webp`) return null;
      return {kind:"images",key:media.object_key};
    }},
    "../middleware/auth": (_req,_res,next)=>next(),
    "../middleware/requireModerator": (_req,_res,next)=>next(),
    "../services/independentMediaReview": (reviewerId, ownerId)=>
      fakeEnv.BASUBASA_REQUIRE_INDEPENDENT_MEDIA_REVIEW==="1" && (!reviewerId || !ownerId || reviewerId.toLowerCase()===ownerId.toLowerCase()),
    "../services/mediaFlagOverride": require(path.resolve(BACKEND, "services/mediaFlagOverride.js")),
    "../services/mediaReviewAuthorization": signer
  };
  const router = fromSource(ROUTE, (id)=> {
    if (Object.prototype.hasOwnProperty.call(deps,id)) return deps[id];
    throw new Error(`Unexpected route dependency: ${id}`);
  }, fakeEnv);
  const route = router.stack.find(item=>item.route?.path === "/:mediaId/:decision");
  assert.ok(route,"Hardened media-review route missing");
  const handler = route.route.stack.at(-1).handle;
  async function review(decision="approve", note) {
    const req = {params:{mediaId,decision}, body:note===undefined?{}:{note},user};
    const res={code:200,headers:{},body:null,
      set(k,v){this.headers[k]=v;return this;},
      status(code){this.code=code;return this;},
      json(body){this.body=body;return this;}};
    await handler(req,res);
    assert.equal(res.headers["Cache-Control"],"no-store");
    return res;
  }
  return {s,review};
}

test("signed, session-fresh and scan-attested R2 approval commits with audit",async()=>{
 const {s,review}=makeHarness(); const r=await review();
 assert.equal(r.code,200); assert.equal(r.body?.approved,true);
 assert.equal(s.signedCalls,1); assert.equal(s.liveCalls,1);
 assert.equal(s.headCalls,1); assert.equal(s.digestCalls,1);
 assert.equal(s.audits.length,1); assert.equal(s.commits,1);
 assert.deepEqual(s.releases,[false]);
 for(const k of ["SET TRANSACTION ISOLATION LEVEL READ COMMITTED", "SET LOCAL lock_timeout", "SET LOCAL statement_timeout", "SET LOCAL idle_in_transaction_session_timeout"])
  assert.ok(s.queries.some(q=>q.startsWith(k)),`missing transaction setting: ${k}`);
});
test("repeated approval and revoke then reapproval are blocked",async()=>{
 const {s,review}=makeHarness(); assert.equal((await review()).code,200);
 assert.equal((await review()).code,409);assert.equal(s.audits.length,1);
 assert.equal((await review("revoke","Policy breach")).code,200);
 assert.equal((await review()).code,409);assert.equal(s.audits.length,2);
});
test("rejection reason required and rejection blocks later approval",async()=>{
 const {s,review}=makeHarness();assert.equal((await review("reject")).code,400);
 assert.equal((await review("reject","Disallowed")).code,200);
 assert.equal((await review()).code,409);assert.equal(s.audits.length,1);
});
test("pending media without verified scan cannot be approved",async()=>{
 const {s,review}=makeHarness({scanGood:false});assert.equal((await review()).code,409);
 assert.equal(s.audits.length,0);assert.equal(s.commits,0);assert.ok(s.rollbacks);
});
test("R2 HEAD length and MIME mismatches are denied",async()=>{
 for(const opt of [{remoteSize:12},{remoteType:"application/octet-stream"}]){
  const {s,review}=makeHarness(opt);assert.equal((await review()).code,409);
  assert.equal(s.digestCalls,0);assert.equal(s.commits,0);
 }
});
test("unavailable R2 refuses approval without commit",async()=>{
 const {s,review}=makeHarness({remoteError:true});assert.equal((await review()).code,503);
 assert.equal(s.digestCalls,0);assert.equal(s.audits.length,0);
});
test("R2 byte digest mismatches and outages refuse approval",async()=>{
 for(const [code,want] of [["R2_IMAGE_DIGEST_MISMATCH",409],["R2_IMAGE_DIGEST_UNAVAILABLE",503]]){
  const {s,review}=makeHarness({digestError:code}); assert.equal((await review()).code,want);
  assert.equal(s.audits.length,0);assert.equal(s.commits,0);
 }
});
test("signed SQL authorization denies missing and unauthorized permit",async()=>{
 for(const [key,want] of [["authMissing",404],["authDenied",503]]){
  const {s,review}=makeHarness({[key]:true});assert.equal((await review()).code,want);
  assert.equal(s.headCalls,0);assert.equal(s.audits.length,0);assert.equal(s.commits,0);
 }
});
test("session revocation detected before mutation",async()=>{
 const {s,review}=makeHarness({staleSession:true}); assert.equal((await review()).code,503);
 assert.equal(s.liveCalls,1);assert.equal(s.audits.length,0);assert.equal(s.commits,0);
 assert.ok(s.rollbacks>=1);
});
test("independent policy and reviewer/owner separation required",async()=>{
 for(const opt of [{noIndependentPolicy:true},{selfReview:true}]){
  const {s,review}=makeHarness(opt);assert.equal((await review()).code,opt.selfReview?403:503);
  assert.equal(s.audits.length,0);assert.equal(s.commits,0);
 }
});
test("invalid storage binding denied before R2 traffic",async()=>{
 const {s,review}=makeHarness({badBinding:true});assert.equal((await review()).code,409);
 assert.equal(s.headCalls,0);assert.equal(s.audits.length,0);
});
test("audit insert errors and zero-row acknowledgments always roll back",async()=>{
 for(const opt of [{failAudit:true},{zeroAudit:true}]){
  const {s,review}=makeHarness(opt);assert.equal((await review()).code,503);
  assert.equal(s.commits,0);assert.ok(s.rollbacks>=1);
  assert.equal(s.media.public_delivery_status,"pending");assert.equal(s.audits.length,0);
 }
});
test("uncertain COMMIT discards pooled connection",async()=>{
 const {s,review}=makeHarness({commitError:true});assert.equal((await review()).code,503);
 assert.deepEqual(s.releases,[true]);assert.equal(s.rollbacks,0);
});
