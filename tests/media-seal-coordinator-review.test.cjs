"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const root = path.resolve(__dirname, "..");
const { sealCandidateInReviewLab, GUARD_QUERY } = require("../review_proposals/mediaSealCoordinator_REVIEW_ONLY.cjs");
const mediaId = "11111111-1111-4111-8111-111111111111";
const media = {id:mediaId,owner_account_id:"22222222-2222-4222-8222-222222222222",deleted_at:null,status:"ready", storage_provider:"r2",object_key:"posts/images/33333333-3333-4333-8333-333333333333.webp",media_type:"image",mime_type:"image/webp",size_bytes:123};
const allClear = Object.fromEntries(["posts","reels","stories","avatars","story_uploads","copyright_cases","audio_cases","story_reports","holds","legacy_allowlist","unresolved_safety","recent_review","prior_cleanup","other_delete_outbox"].map(k=>[k,false]));
allClear.media_key_owners=1;
function scenario({flag=null, failCommit=false, failRollback=false, missingKey=false, due=true, existingSeal=false}={}) {
  const commands=[];
  let releaseReason = "unreleased";
  const client={
    async query(sql,params) {
      commands.push([sql,params]);
      if (sql==="BEGIN" || sql.startsWith("SET LOCAL")) return {rowCount:0,rows:[]};
      if (sql==="COMMIT") {if(failCommit) throw Error("uncertain commit");return {rowCount:0,rows:[]};}
      if (sql==="ROLLBACK") {if(failRollback) throw Error("rollback failed");return {rowCount:0,rows:[]};}
      if (sql.startsWith("SELECT * FROM public.media_assets")) return {rowCount:1,rows:[media]};
      if (sql.includes("SELECT state, eligible_at")) return {rowCount:1,rows:[{state:"candidate",due}]};
      if (sql.includes("SELECT original_media_id")) return {rowCount:missingKey?0:1,rows:missingKey?[]:[{original_media_id:mediaId}]};
      if (sql.includes("SELECT media_id FROM public.basubasa_media_deletion_seals")) return {rowCount:existingSeal?1:0,rows:existingSeal?[{media_id:mediaId}]:[]};
      if (sql===GUARD_QUERY) return {rowCount:1,rows:[flag?{...allClear,[flag]:true}:allClear]};
      if (sql.includes("INSERT INTO public.basubasa_media_deletion_seals")) return {rowCount:1,rows:[{media_id:mediaId}]};
      throw Error("Unexpected SQL: "+sql);
    },
    release(error) {releaseReason=error || null;}
  };
  return {pool:{connect:async()=>client}, commands, released:()=>releaseReason};
}
test("review-only sealer never appears in live backend scripts or migrations",()=>{
  assert.equal(fs.existsSync(path.join(root,"backend/services/mediaSealCoordinator_REVIEW_ONLY.cjs")),false);
  assert.equal(fs.existsSync(path.join(root,"backend/migrations/mediaSealCoordinator_REVIEW_ONLY.cjs")),false);
  const fenced=fs.readFileSync(path.join(root,"backend/services/mediaCleanupObjectRemover.js"),"utf8");
  assert.match(fenced,/MEDIA_LEASE_PROTOCOL_UNACCEPTED/);
});
test("sealer keeps sorted account lock discovery ahead of media and queue locks",async()=>{
  const s=scenario();const r=await sealCandidateInReviewLab(s.pool,mediaId);
  assert.deepEqual(r,{status:"SEALED_ONLY",physicalDeletionAuthorized:false});
  assert.equal(s.released(),null);
  const q=s.commands.map(([sql])=>sql);
  assert.ok(q.indexOf("SELECT * FROM public.media_assets WHERE id=$1 FOR UPDATE") < q.findIndex(v=>v.includes("SELECT state, eligible_at")));
  assert.ok(q.findIndex(v=>v.includes("SELECT state, eligible_at")) < q.findIndex(v=>v.includes("SELECT original_media_id")));
  assert.ok(q.indexOf(GUARD_QUERY) < q.findIndex(v=>v.includes("INSERT INTO public.basubasa_media_deletion_seals")));
  assert.ok(q.indexOf("COMMIT") > q.findIndex(v=>v.includes("INSERT INTO public.basubasa_media_deletion_seals")));
  assert.equal(q.includes("ROLLBACK"),false);
  assert.doesNotMatch(q.join("\n"),/deleteObject|unlink\(|DELETE FROM public\.media_assets/i);
});
for(const flag of Object.keys(allClear).filter(x=>x!=="media_key_owners")) {
  test(`sealer refuses and rolls back on ${flag}`, async()=>{
    const s=scenario({flag});const r=await sealCandidateInReviewLab(s.pool,mediaId);
    assert.equal(r.reason,"ATTACHMENT_OR_EVIDENCE_PRESENT");
    assert.ok(s.commands.some(([sql])=>sql==="ROLLBACK"));
    assert.ok(!s.commands.some(([sql])=>sql.includes("INSERT INTO public.basubasa_media_deletion_seals")));
    assert.equal(s.released(),null);
  });
}
test("sealer refuses stale cleanup, missing key reservation and pre-existing seal",async()=>{
  for(const config of [{due:false},{missingKey:true},{existingSeal:true}]){
    const s=scenario(config);const r=await sealCandidateInReviewLab(s.pool,mediaId);
    assert.equal(r.status,"REFUSED"); assert.equal(s.released(),null);
    assert.ok(s.commands.some(([sql])=>sql==="ROLLBACK"));
  }
});
test("failed commit discards connection even when rollback returns",async()=>{
  const s=scenario({failCommit:true}); await assert.rejects(()=>sealCandidateInReviewLab(s.pool,mediaId),/uncertain commit/);
  assert.match(s.released().message,/uncertain commit/);
});
test("failed rollback discards connection",async()=>{
  const s=scenario({missingKey:true,failRollback:true});
  await assert.rejects(()=>sealCandidateInReviewLab(s.pool,mediaId),/Sealer rollback failed/);
  assert.match(s.released().message,/rollback failed/);
});
