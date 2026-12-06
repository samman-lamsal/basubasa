'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {makeRestrictedModerationTransaction}=require('../review_proposals/r2RestrictedModerationTransaction_REVIEW_ONLY.cjs');
const id='550e8400-e29b-41d4-a716-446655440001';
const owner='550e8400-e29b-41d4-a716-446655440002';
const lease='550e8400-e29b-41d4-a716-446655440003';
const bytes=Buffer.from('RIFF....WEBPsource fake');
const sha=createHash('sha256').update(bytes).digest('hex');
function getPort(kind='image'){
 const calls=[];
 const claim={media_id:id,lease_token:lease,owner_account_id:owner,
  storage_provider:'r2',status:'ready',deleted_at:null,account_status:'active',
  media_type:kind,mime_type:kind==='image'?'image/webp':'video/mp4',
  purpose:kind==='image'?'post':'reel',object_key:kind==='image'?`posts/images/${id}.webp`:`reels/videos/${id}.mp4`,
  size_bytes:bytes.length,expected_sha256:sha,bucket_kind:kind==='image'?'images':'reels'};
 const db={query:async(sql,params)=>{
   calls.push({sql,params});
   if(sql.includes('recover_r2_scan'))return {rows:[{recovered:0}]};
   if(sql.includes('claim_r2_scan'))return {rowCount:1,rows:[claim]};
   if(sql.includes('complete_r2_scan'))return {rows:[{applied:true}]};
   if(sql.includes('fail_r2_scan'))return {rows:[{applied:true}]};
   throw new Error('Unexpected SQL');
 }};
 const seen=[];
 const port=makeRestrictedModerationTransaction({db,
  receiptRead:async m=>{seen.push(m);assert.equal(m.id,id);return Buffer.from(bytes)},
  scanImage:async (_b,m)=>{assert.equal(m.id,id);return {model:'omni-moderation-latest',decision:'candidate_clear',flagged:false,triggered_categories:[]}},
  scanVideo:async (_b,m)=>{assert.equal(m.id,id);return {model:'omni-moderation-latest',decision:'review',scan_type:'sampled_video_frames',triggered_categories:[],further_review_required:true,frames_scanned:2,review_frame_numbers:[],flagged_frame_numbers:[]}}
 });
 return {port,calls,seen};
}
test('image scan hands canonical media.id to the accepted R2 reader',async()=>{
 const f=getPort();assert.equal((await f.port.runOne('image')).status,'clear');
 assert.equal(f.seen.length,1);assert.equal(f.calls.length,3);
});
test('video scan hands canonical media.id and never automatic public clearance',async()=>{
 const f=getPort('video');assert.equal((await f.port.runOne('video')).status,'review');
 assert.equal(f.seen.length,1);assert.equal(f.calls[2].params[2],'review');
});
