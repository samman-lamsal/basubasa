"use strict";
const {test}=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const {normalizeVideoEvidence,makeExistingVideoSamplerAdapter}=require('../review_proposals/r2RestrictedVideoEvidence_REVIEW_ONLY.cjs');
const base={model:'omni-moderation-latest',decision:'review',scan_type:'sampled_video_frames',triggered_categories:[],
  frames_scanned:3,further_review_required:true,review_frame_numbers:[],flagged_frame_numbers:[]};
test('valid empty frame evidence remains explicitly empty',()=>{
 const out=normalizeVideoEvidence(base);
 assert.deepEqual(out.review_frame_numbers,[]);
 assert.deepEqual(out.flagged_frame_numbers,[]);
});
test('missing lists, invalid indexes, duplicates and invented clean fail closed',()=>{
 for (const bad of [
  {review_frame_numbers:undefined},{flagged_frame_numbers:undefined},
  {review_frame_numbers:[4]},{review_frame_numbers:[1,1]},
  {review_frame_numbers:['1']},{review_frame_numbers:[-1]},
  {flagged_frame_numbers:[1]},{frames_scanned:0},
  {decision:'candidate_clear'},{further_review_required:false}
 ]) assert.throws(()=>normalizeVideoEvidence({...base,...bad}));
});
test('flagged frames remain visible for human review',()=>{
 const r=normalizeVideoEvidence({...base,review_frame_numbers:[2,1],flagged_frame_numbers:[2]});
 assert.deepEqual(r.review_frame_numbers,[1,2]);assert.deepEqual(r.flagged_frame_numbers,[2]);
});
test('adapter copies bytes and retains flagged review frames',async()=>{
 const bytes=Buffer.from('synthetic video bytes'),sha=crypto.createHash('sha256').update(bytes).digest('hex');
 const adapter=makeExistingVideoSamplerAdapter({scanVideo:async(_media,read)=>{
  const internal=await read();internal.fill(0);
  return {content_sha256:sha,scan_type:'sampled_video_frames',triggered_categories:[],frames_scanned:3,
   review_frame_numbers:[2],further_review_required:true};
 }});
 const r=await adapter(bytes,{id:'synthetic'});
 assert.equal(bytes.toString(),'synthetic video bytes');
 assert.equal(r.decision,'review');assert.deepEqual(r.review_frame_numbers,[2]);
 assert.deepEqual(r.flagged_frame_numbers,[2]);
});
test('sampler digest mismatch cannot become review clearance',async()=>{
 const bytes=Buffer.from('source');
 const bad=makeExistingVideoSamplerAdapter({scanVideo:async()=>({content_sha256:'0'.repeat(64),
  scan_type:'sampled_video_frames',triggered_categories:[],frames_scanned:2,review_frame_numbers:[],further_review_required:true})});
 await assert.rejects(bad(bytes,{}),{code:'VideoSamplerDigestMismatch'});
});
test('human review and public delivery require explicit frame-review arrays',()=>{
 const route=fs.readFileSync(path.resolve(__dirname,'../backend/routes/mediaReview.js'),'utf8');
 const delivery=fs.readFileSync(path.resolve(__dirname,'../backend/services/publicMediaAccess.js'),'utf8');
 for (const s of [route,delivery]){
  assert.match(s,/review_frame_numbers/);assert.match(s,/jsonb_array_length/);
 }
 const sql=fs.readFileSync(path.resolve(__dirname,'../review_proposals/20261020_restricted_r2_moderation_lease_REVIEW_ONLY.sql'),'utf8');
 assert.match(sql,/jsonb_typeof\(p_summary->'review_frame_numbers'\)='array'/);
 assert.match(sql,/jsonb_typeof\(p_summary->'flagged_frame_numbers'\)='array'/);
});
