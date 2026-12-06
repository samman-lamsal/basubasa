"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const Module = require("node:module");
const ROOT = path.resolve(__dirname, "..");
const ID = "f4cfe8c0-6813-42d1-9c05-2e1e63bd6bb9";
const OWNER = "9e84fb20-2c4a-4de0-99b3-2719c6ccdb37";
const LEASE = "2026-10-18T10:00:00.000Z";
const job = {media_id: ID, lease_expires_at: LEASE};
function media(type) {
  return { id: ID, owner_account_id: OWNER,
    object_key: type === "image" ? `posts/images/${ID}.webp` : `reels/videos/${ID}.mp4`,
    storage_provider: "r2", purpose: type === "image" ? "post" : "reel",
    size_bytes: type === "image" ? 2048 : 4096,
    status:"ready", deleted_at:null, account_status:"active", media_type:type,
    mime_type:type === "image" ? "image/webp" : "video/mp4"};
}
function loadWorker(type, db) {
  const file = path.join(ROOT, "backend/services",type === "image" ? "mediaSafetyWorker.js" : "mediaSafetyVideoWorker.js");
  const code = fs.readFileSync(file, "utf8") + `\nmodule.exports.__identityReview = { ${type === "image" ? "persistImageScan" : "persistVideoScan"} };`;
  const m = new Module(file, module);
  m.filename = file;
  m.paths = Module._nodeModulePaths(path.dirname(file));
  const originalRequire = m.require.bind(m);
  m.require = (spec) => {
    if (spec === "../db") return db;
    if (spec === "./r2Storage") return {};
    if (spec === "./openaiModeration") return {};
    if (spec === "./mediaSafetyLeaseRecovery") return {recoverExpiredProcessingLeases() {throw Error("MUST_NOT_RECOVER");}};
    return originalRequire(spec);
  };
  m._compile(code, file);
  return type === "image" ? m.exports.__identityReview.persistImageScan : m.exports.__identityReview.persistVideoScan;
}
const ai = {decision:"candidate_clear", flagged:false, model:"omni-moderation-latest", categories:{sexual:false}};
const videoSummary = {content_sha256:crypto.createHash("sha256").update("video-fixture").digest("hex"),
  scan_type:"sampled_video_frames",frames_scanned:12,
  review_frame_numbers:[],flagged_frame_numbers:[],triggered_categories:[],further_review_required:true}; // shape emitted by the video worker (category evidence required)
function fakeDb(type, current, statements) {
  return {async query(sql, params) {
    statements.push({sql,params});
    const offset = type === "image" ? 5 : 3;
    assert.match(sql,/AND EXISTS\s*\(\s*SELECT 1 FROM media_assets m/s);
    assert.match(sql,/JOIN accounts a ON a\.id = m\.owner_account_id/);
    assert.match(sql,/FOR SHARE OF m, a/);
    for (const fragment of ["m.status = 'ready'","m.deleted_at IS NULL","a.status = 'active'",
      `m.media_type = '${type}'`, `m.mime_type = '${type === "image" ? "image/webp" : "video/mp4"}'`]) {
      assert.ok(sql.includes(fragment), `missing ${fragment}`);
    }
    assert.deepEqual(params.slice(offset,offset + 5), [current.before.object_key,
      current.before.storage_provider,current.before.purpose,current.before.size_bytes,
      current.before.owner_account_id]);
    const actual = current.after;
    const same = ["object_key","storage_provider","purpose","size_bytes","owner_account_id"]
      .every(key => String(actual[key]) === String(current.before[key]));
    const accepted = same && actual.status === "ready" && actual.deleted_at == null &&
      actual.account_status === "active" && actual.media_type === type &&
      actual.mime_type === (type === "image" ? "image/webp" : "video/mp4");
    return {rowCount:accepted?1:0};
  }};
}
for (const type of ["image","video"]) {
  async function invoke(change={}) {
    const before=media(type), after={...before,...change};
    const current={before,after};const statements=[];
    const persist=loadWorker(type,fakeDb(type,current,statements));
    const call=()=>type === "image" ? persist(job,before,ai,crypto.createHash("sha256").update("scan-fixture").digest("hex")) : persist(job,before,videoSummary);
    return {call, statements};
  }
  test(`${type}: valid unchanged object is recorded only under the current leased scan`,async()=>{
    const {call, statements}=await invoke();
    const response=await call();
    assert.equal(type === "image" ? response : undefined,type === "image" ? "clear" : undefined);
    assert.equal(statements.length,1);
    assert.equal(statements[0].params[0],ID);
    assert.equal(statements[0].params[1],LEASE);
  });
  test(`${type}: replacing object key during scan cannot record a successful scan`,async()=>{
    const {call}=await invoke({object_key:"reels/videos/other.mp4"});
    await assert.rejects(call,/JobLeaseLost/);
  });
  test(`${type}: a change to owner, purpose or provider during scan is refused`,async()=>{
    for (const delta of [
      {owner_account_id:"114100d1-7047-4fa0-98ff-52d2d8c60bd1"},
      {purpose:"avatar"},{storage_provider:"local"},{size_bytes:12}
    ]) {const {call}=await invoke(delta);await assert.rejects(call,/JobLeaseLost/);}
  });
  test(`${type}: removal, account ban or media quarantine during scan is refused`,async()=>{
    for (const delta of [{status:"pending"},{deleted_at:new Date()},
      {account_status:"banned"},{mime_type:"application/octet-stream"}]) {
      const {call}=await invoke(delta);await assert.rejects(call,/JobLeaseLost/);
    }
  });
}
test("image flagged-category response still records review rather than clear",async()=>{
  const rows=[], before=media("image");
  const persist=loadWorker("image",fakeDb("image",{before,after:before},rows));
  const result=await persist(job,before,{...ai,flagged:true,decision:"review",categories:{sexual:true}},crypto.createHash("sha256").update("flagged-image").digest("hex"));
  assert.equal(result,"review");
  assert.equal(rows[0].params[2],"review");
  assert.deepEqual(JSON.parse(rows[0].params[4]).triggered_categories,["sexual"]);
});
