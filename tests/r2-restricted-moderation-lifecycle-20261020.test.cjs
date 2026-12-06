'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const path=require('node:path');
const crypto=require('node:crypto');
const modulePath=path.resolve(__dirname,'../review_proposals/r2RestrictedModerationLifecycle_REVIEW_ONLY.cjs');
const transaction=require('../review_proposals/r2RestrictedModerationTransaction_REVIEW_ONLY.cjs');
const U1='550e8400-e29b-41d4-a716-446655440001';
const U2='550e8400-e29b-41d4-a716-446655440002';
const U3='550e8400-e29b-41d4-a716-446655440003';
const bytes=Buffer.from('fake mp4 / image bytes');
const sha=crypto.createHash('sha256').update(bytes).digest('hex');
function load(env){
 const out={exports:{}};
 const makeAttestedWorkerRead=()=>async()=>Buffer.from(bytes);
 vm.runInNewContext(fs.readFileSync(modulePath,'utf8'),{
   module:out,exports:out.exports,Buffer,process:{env},console,
   require(spec){
     if(spec==='node:crypto') return crypto;
     if(spec.includes('r2RestrictedModerationTransaction')) return transaction;
     if(spec.includes('r2ScannerWorkerComposition')) return {makeAttestedWorkerRead};
     throw new Error('unexpected imported module: '+spec);
   }
 },{filename:modulePath});
 return out.exports.createLocalRestrictedModerationLifecycle;
}
function prepare(type='image'){
 const updates=[];
 const claim={media_id:U1,lease_token:U2,owner_account_id:U3,
   media_type:type,storage_provider:'r2',mime_type:type==='image'?'image/webp':'video/mp4',
   bucket_kind:type==='image'?'images':'reels',object_key:type==='image'?'posts/images/a.webp':'reels/videos/a.mp4',
   size_bytes:bytes.length,purpose:type==='image'?'post':'reel',expected_sha256:sha,
   status:'ready',deleted_at:null,account_status:'active'};
 const db={async query(sql,params){
   updates.push({sql,params});
   if(sql.includes('basubasa_recover_r2_scan'))return {rows:[{recovered:0}]};
   if(sql.includes('basubasa_claim_r2_scan'))return {rowCount:1,rows:[claim]};
   if(sql.includes('basubasa_complete_r2_scan'))return {rows:[{applied:true}]};
   throw Error('unexpected SQL: '+sql);
 }};
 const scannerReceiptPool={connect(){}};
 const webPool={query(){}};
 const r2={headObject(){},getObject(){}};
 return {updates,db,scannerReceiptPool,webPool,r2};
}
const env=()=>({NODE_ENV:'test',BASUBASA_EXPLICIT_LOCAL_MODERATION_TX_ACCEPTANCE:'YES'});
test('cannot create local moderation outside explicit test gate',()=>{
 const make=load({NODE_ENV:'production'});
 assert.throws(()=>make({}),e=>e.code==='R2_MODERATION_NOT_RELEASED');
});
test('rejects merged web and scanner pools before any I/O',()=>{
 const make=load(env());const f=prepare();
 assert.throws(()=>make({...f,db:f.webPool}),/Three separate scanner/);
});
test('actual image provider output is normalized into lease-bound finalization',async()=>{
 const make=load(env()), f=prepare('image');
 const api=make({...f,imageModeration:async(buf,mime)=>{
   assert.equal(mime,'image/webp'); assert.equal(buf.toString(),bytes.toString());
   return {model:'omni-moderation-latest',decision:'candidate_clear',flagged:false,
     categories:{'sexual':false,'violence':false}};
 },videoScan:async()=>{throw Error('not called');}});
 const result=await api.runOne('image');
 assert.equal(result.status,'clear');
 assert.equal(f.updates.length,3);
 assert.equal(f.updates[2].params[3],sha);
 assert.deepEqual(JSON.parse(f.updates[2].params[4]).triggered_categories,[]);
});
test('existing video sampler digest must match original verified bytes',async()=>{
 const make=load(env()), f=prepare('video');
 const api=make({...f,imageModeration:async()=>{throw Error('not called');},
   videoScan:async(_media,read)=>{
     const b=await read();return {
       content_sha256:crypto.createHash('sha256').update(b).digest('hex'),
       scan_type:'sampled_video_frames',triggered_categories:[],further_review_required:true,frames_scanned:6,review_frame_numbers:[]};
   }});
 assert.equal((await api.runOne('video')).status,'review');
 assert.equal(f.updates[2].params[2],'review');
});
test('forged video evidence cannot become a review clearance',async()=>{
 const make=load(env()), f=prepare('video');
 const api=make({...f,imageModeration:async()=>{},videoScan:async()=>({
   content_sha256:'0'.repeat(64),scan_type:'sampled_video_frames',triggered_categories:[],
   frames_scanned:6,further_review_required:true})});
 // SQL-fail writer isn't in this fake so an exception must not result in a
 // successful commit or any public approval.
 await assert.rejects(api.runOne('video'));
 assert.equal(f.updates.some(x=>x.sql.includes('complete_r2_scan')),false);
});
