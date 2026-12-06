"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");

const ROOT = path.resolve(__dirname, "..");
const STORY_FILE = path.join(ROOT, "backend/services/storyAccess.js");
const IMAGE_FILE = path.join(ROOT, "backend/services/mediaSafetyWorker.js");
const VIDEO_FILE = path.join(ROOT, "backend/services/mediaSafetyVideoWorker.js");
const ID = "efc2127c-53ea-4d7e-8fed-922853e9136d";
const OTHER = "a96b562d-32b4-4c4d-b091-3f71c5faf014";

// Compile actual review source with only the DB dependency replaced.
// Never call a real storage, Moderation, network or PostgreSQL service.
function loadSource(file, probe, db) {
  const code = fs.readFileSync(file, "utf8") + `\nmodule.exports.__probe = { ${probe} };`;
  const m = new Module(file, module);
  m.filename = file;
  m.paths = Module._nodeModulePaths(path.dirname(file));
  const originalRequire = m.require.bind(m);
  m.require = spec => {
    if (spec === "../db") return db;
    if (spec === "./r2Storage") return {
      headObject() { throw Error("R2_USED_IN_OFFLINE_TEST"); },
      createSignedReadUrl() { throw Error("R2_USED_IN_OFFLINE_TEST"); }
    };
    if (spec === "./openaiModeration") return {
      moderateImageBuffer() { throw Error("AI_USED_IN_OFFLINE_TEST"); }
    };
    if (spec === "./mediaSafetyLeaseRecovery") return {
      recoverExpiredProcessingLeases() { throw Error("LEASE_USED_IN_OFFLINE_TEST"); }
    };
    return originalRequire(spec);
  };
  m._compile(code, file);
  return m.exports.__probe;
}
function image(purpose = "post", id = ID, key = `posts/images/${id}.webp`) {
  return {id, purpose, object_key:key, storage_provider:"r2", status:"ready",
    deleted_at:null, account_status:"active", media_type:"image",
    mime_type:"image/webp", size_bytes:32};
}
function video(purpose = "story", id=ID, key=`reels/videos/${id}.mp4`) {
  return {id,purpose,object_key:key,storage_provider:"r2",media_type:"video",
    mime_type:"video/mp4",size_bytes:2048};
}
const readSQL = fs.readFileSync(STORY_FILE,"utf8");
function getStoryQueries() {
  const queries=[];
  const pool = {async query(q) {queries.push(q);return {rows:[],rowCount:0};}};
  const m = new Module(STORY_FILE,module);
  m.filename=STORY_FILE;
  m.paths=Module._nodeModulePaths(path.dirname(STORY_FILE));
  const original=m.require.bind(m);
  m.require=s=>s==="../db"?pool:original(s);
  m._compile(readSQL,STORY_FILE);
  return {api:m.exports,queries};
}
function requiresBothEmptyFrameLists(sql) {
  for (const field of ["review_frame_numbers","flagged_frame_numbers"]) {
    assert.match(sql,new RegExp(`jsonb_typeof\\(j\\.result_summary->'${field}'\\) = 'array'`));
    assert.match(sql,new RegExp(`jsonb_array_length\\(j\\.result_summary->'${field}'\\) = 0`));
  }
  assert.doesNotMatch(sql,/j\.result_summary->'(?:review_frame_numbers|flagged_frame_numbers)' IS NULL/);
  assert.match(sql,/ELSE FALSE END/);
}
test("Story metadata visibility query independently rejects flagged and review frame evidence",async()=>{
  const {api,queries}=getStoryQueries();
  assert.equal(await api.visibleStory(ID,OTHER),null);
  assert.equal(queries.length,1);
  requiresBothEmptyFrameLists(queries[0]);
  assert.match(queries[0],/s\.expires_at > NOW\(\)/);
});
test("Highlight visibility uses the same complete scan gate without using Story expiry",async()=>{
  const {api,queries}=getStoryQueries();
  assert.equal(await api.visibleHighlightStory(OTHER,ID,OTHER),null);
  assert.equal(queries.length,1);
  requiresBothEmptyFrameLists(queries[0]);
  assert.doesNotMatch(queries[0],/s\.expires_at > NOW\(\)/);
});
test("Story video attachment requires independent empty frame evidence",()=>{
  const {api}=getStoryQueries();
  requiresBothEmptyFrameLists(api.attachableApprovedVideoSQL);
  assert.match(api.attachableApprovedVideoSQL,/m\.purpose='story'/);
  assert.match(api.attachableApprovedVideoSQL,/m\.public_delivery_status='approved'/);
});
// Current policy (November 2 findings): AI scans can never publish a Story image on their own. The
// former auto-clear switch was removed; delivery requires moderator approval with the latest decision
// 'approve'. Video publication stays behind its feature gates.
test("Story images require moderator approval (no AI auto-clear); video publish stays feature gated",()=>{
  assert.doesNotMatch(readSQL,/BASUBASA_STORY_AUTO_CLEAR_IMAGES/);
  assert.match(readSQL,/m\.public_delivery_status = 'approved'/);
  assert.match(readSQL,/BASUBASA_STORY_VIDEO_PUBLISH_ENABLED/);
  assert.match(readSQL,/AND j\.status = 'clear'/);
});
test("image safety worker admits only canonical matching post, avatar and thumbnail keys",()=>{
  const {validateMedia}=loadSource(IMAGE_FILE,"validateMedia",{});
  for (const ok of [
    image(),
    image("avatar",ID,`avatars/${ID}.webp`),
    image("reel",ID,`reels/thumbnails/${ID}.webp`)
  ]) assert.doesNotThrow(()=>validateMedia(ok));
});
test("image safety worker rejects substituted UUID and mismatched purpose before reading bytes",()=>{
  const {validateMedia}=loadSource(IMAGE_FILE,"validateMedia",{});
  for (const bad of [
    image("post", ID, `posts/images/${OTHER}.webp`),
    image("avatar",ID,`posts/images/${ID}.webp`),
    image("post",ID,`avatars/${ID}.webp`),
    image("post",ID,`posts/images/${ID}.mp4`),
    image("story",ID,`posts/images/${ID}.webp`),
    {...image(), size_bytes:9_000_000}
  ]) assert.throws(()=>validateMedia(bad),/IneligibleMedia/);
});
test("video safety worker accepts properly identified private Story and Reel videos",async()=>{
  let row=video();
  const db={async query(){return {rowCount:1,rows:[row]};}};
  const {getMedia}=loadSource(VIDEO_FILE,"getMedia",db);
  assert.equal((await getMedia(ID)).id,ID);
  row=video("reel");
  assert.equal((await getMedia(ID)).purpose,"reel");
});
test("video safety worker rejects wrong UUID, purpose, or impossible size before ffprobe",async()=>{
  let row=video();
  const db={async query(){return {rowCount:1,rows:[row]};}};
  const {getMedia}=loadSource(VIDEO_FILE,"getMedia",db);
  for (const bad of [
    video("story",ID,`reels/videos/${OTHER}.mp4`),
    video("post",ID,`reels/videos/${ID}.mp4`),
    video("story",ID,`reels/thumbnails/${ID}.webp`),
    {...video(),size_bytes:50_000_001}
  ]) {row=bad;await assert.rejects(()=>getMedia(ID),/InvalidVideoMetadata/);}
});
test("review source keeps both workers' canonical IDs from the database row",()=>{
  const img=fs.readFileSync(IMAGE_FILE,"utf8");
  const vid=fs.readFileSync(VIDEO_FILE,"utf8");
  for (const s of [img,vid]) {
    assert.match(s,/reviewMediaStorageBinding\(media\)/);
    assert.doesNotMatch(s,/!IMAGE_KEY\.test|!VIDEO_KEY\.test/);
  }
  assert.match(img,/m\.purpose/);
  assert.match(vid,/SELECT m\.id, m\.purpose/);
});
