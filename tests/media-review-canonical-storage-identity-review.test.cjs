"use strict";
process.env.BASUBASA_MEDIA_REVIEW_KEY_HEX=require('node:crypto').randomBytes(32).toString('hex'); // synthetic test-only key
const {test} = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const {Readable} = require("node:stream");
const SCANNED_BYTES=Buffer.alloc(32,7);
const SCANNED_DIGEST=crypto.createHash("sha256").update(SCANNED_BYTES).digest("hex");
const {reviewMediaStorageBinding:bind} = require("../backend/services/reviewMediaStorageBinding");
const {publicR2KeyBinding:publicBind} = require("../backend/services/publicR2KeyBinding");
const verifyLocal = require("../backend/services/localMediaReviewIntegrity");

const ID="10000000-0000-4000-8000-000000000001";
const OTHER="10000000-0000-4000-8000-000000000009";
const OWNER="10000000-0000-4000-8000-000000000002";
const MOD="10000000-0000-4000-8000-000000000003";
function row(purpose="avatar",media_type="image",storage_provider="r2") {
  const key={post:`posts/images/${ID}.webp`,avatar:`avatars/${ID}.webp`,reel:media_type==="video"?`reels/videos/${ID}.mp4`:`reels/thumbnails/${ID}.webp`,story:`reels/videos/${ID}.mp4`}[purpose];
  return {id:ID,purpose,media_type,storage_provider,mime_type:media_type==="video"?"video/mp4":"image/webp",object_key:key,size_bytes:32,owner_account_id:OWNER,status:"ready",owner_status:"active",owner_deactivated_at:null,owner_deletion_requested_at:null,deleted_at:null,public_delivery_status:"pending",attached:true};
}
function routeRun(media) {
  const queries=[],routes={},counter={head:0,local:0,updates:0,audits:0};
  const client={
    async query(sql) {
      if(sql==='SET TRANSACTION ISOLATION LEVEL READ COMMITTED'||sql.startsWith('SET LOCAL '))return {};
      if(sql.includes('basubasa_media_review_authorize_v1'))return {rowCount:1,rows:[{result:{outcome:'ok',ownerAccountId:OWNER}}]};
      if(sql.includes('basubasa_media_review_live_v1'))return {rowCount:1,rows:[{live:true}]};
      if(sql.startsWith('SELECT owner_account_id'))return {rowCount:1,rows:[{owner_account_id:OWNER}]};
      if(sql.includes('FROM public.accounts'))return {rowCount:2,rows:[{id:OWNER},{id:MOD,role:'moderator',status:'active',auth_version:1,email_verified_at:new Date(),deactivated_at:null,deletion_requested_at:null}]};
      if(sql.includes('FROM public.sessions'))return {rowCount:1,rows:[{id:MOD}]};
      if(sql==="BEGIN"||sql==="COMMIT"||sql==="ROLLBACK") {queries.push(sql);return {rowCount:0,rows:[]};}
      if(sql.includes("FROM media_assets m"))return {rowCount:1,rows:[media]};
      if(sql.includes("FROM media_safety_jobs j"))return {rowCount:1,rows:[{content_sha256:SCANNED_DIGEST}]};
      if(sql.includes("UPDATE media_assets")){counter.updates++;return {rowCount:1,rows:[{public_delivery_approved_at:new Date()}]};}
      if(sql.includes("INSERT INTO media_delivery_reviews")){counter.audits++;return {rowCount:1,rows:[]};}
      throw Error("Unexpected SQL");
    },release(){}
  };
  const deps={
    '../services/mediaReviewAuthorization':require('../backend/services/mediaReviewAuthorization'),
    '../services/mediaFlagOverride':require('../backend/services/mediaFlagOverride'),
  '../services/safeErrorLog':{logError(){}},
    express:{Router:()=>({post(name,...handlers){routes[name]=handlers.at(-1);}})},
    "node:crypto":require("node:crypto"),
    "../db":{connect:async()=>client},
    "../services/storyReviewEligibility":{pendingStoryVideoSQL:"FALSE"},
    "../services/mutedRenditionReviewEligibility":{reviewableMutedRenditionSQL:"FALSE"},
    "../services/r2Storage":{headObject:async()=>{counter.head++;return {ContentLength:32,ContentType:media.mime_type,ETag:'"scan-etag"'};},getObject:async()=>({ContentLength:32,ContentType:media.mime_type,ETag:'"scan-etag"',Body:Readable.from([SCANNED_BYTES])})},
    "../services/localMediaReviewIntegrity":async()=>{counter.local++;return true;},
    "../services/r2ImageReviewDigest":require("../backend/services/r2ImageReviewDigest"),
    "../services/r2VideoReviewDigest":require("../backend/services/r2VideoReviewDigest"),
    "../services/reviewMediaStorageBinding":{reviewMediaStorageBinding:bind},
    "../middleware/auth":()=>{},"../middleware/requireModerator":()=>{},
    "../services/independentMediaReview":()=>false
  };
  const res={statusCode:200,body:null,set(){return this;},status(n){this.statusCode=n;return this;},json(b){this.body=b;return this;}};
  const script=fs.readFileSync(path.join(__dirname,"../backend/routes/mediaReview.js"),"utf8");
  vm.runInNewContext(script,{require:(name)=>{assert(name in deps,`Unexpected dependency: ${name}`);return deps[name];},
    console:{error(){}},module:{exports:{}},Date,Error,process:{env:{BASUBASA_REQUIRE_INDEPENDENT_MEDIA_REVIEW:"1"}}},{filename:"mediaReview.js"}); // TC63 policy flag
  const req={params:{mediaId:ID,decision:"approve"},body:{},user:{id:MOD,sessionId:MOD,authVersion:1}};
  return {run:async()=>routes["/:mediaId/:decision"](req,res),res,counter,queries};
}

test("canonical post, avatar and reel image/video bindings remain valid",()=>{
  for(const [purpose,type] of [["post","image"],["avatar","image"],["reel","video"],["reel","image"]]){
    for(const storage of ["r2","local"]){
      const media=row(purpose,type,storage);
      assert.equal(bind(media)?.key,media.object_key);
    }
  }
});
test("reserved private story video is accepted for R2 review but never for public delivery",()=>{
  const media=row("story","video","r2");
  assert.equal(bind(media)?.kind,"reels");
  assert.equal(publicBind(media),null);
  assert.equal(bind({...media,storage_provider:"local"}),null);
});
test("other media UUID and noncanonical spelling are rejected for every type",()=>{
  for(const media of [row("avatar"),row("post"),row("reel","video"),row("story","video")]){
    assert.equal(bind({...media,object_key:media.object_key.replace(ID,OTHER)}),null);
    assert.equal(bind({...media,object_key:media.object_key.toUpperCase()}),null);
  }
});
test("purpose, MIME, media type and storage provider substitution fail closed",()=>{
  const media=row("avatar");
  for(const candidate of [
    {...media,purpose:"post"}, {...media,media_type:"video"},
    {...media,mime_type:"video/mp4"}, {...media,storage_provider:"unknown"},
    {...media,id:"invalid"}
  ])assert.equal(bind(candidate),null);
});
test("moderator never performs R2 HEAD, safety query or audit for cross-media R2 key",async()=>{
  const t=routeRun({...row("avatar"),object_key:`avatars/${OTHER}.webp`});
  await t.run();assert.equal(t.res.statusCode,409);
  assert.equal(t.counter.head,0);assert.equal(t.counter.updates,0);assert.equal(t.counter.audits,0);
  assert.deepEqual(t.queries,["BEGIN","ROLLBACK"]);
});
test("moderator denies cross-media local video before reading local file",async()=>{
  const t=routeRun({...row("reel","video","local"),object_key:`reels/videos/${OTHER}.mp4`});
  await t.run();assert.equal(t.res.statusCode,409);
  assert.equal(t.counter.local,0);assert.equal(t.counter.updates,0);assert.equal(t.counter.audits,0);
});
test("moderator accepts canonical R2 object with safety evidence and audit",async()=>{
  const t=routeRun(row("avatar"));await t.run();
  assert.equal(t.res.statusCode,200);assert.equal(t.counter.head,3);
  assert.equal(t.counter.updates,1);assert.equal(t.counter.audits,1);
  assert(t.queries.includes("COMMIT"));
});
test("local file verifier rejects wrong media UUID before filesystem IO",async()=>{
  const media={...row("avatar","image","local"),object_key:`avatars/${OTHER}.webp`};
  await assert.rejects(verifyLocal(media,SCANNED_DIGEST),/InvalidLocalMetadata/);
});
