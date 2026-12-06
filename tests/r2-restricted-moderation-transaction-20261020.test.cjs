'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {makeRestrictedModerationTransaction,isRestrictedModerationTransaction} =
  require('../review_proposals/r2RestrictedModerationTransaction_REVIEW_ONLY.cjs');
const U1 = '550e8400-e29b-41d4-a716-446655440001';
const U2 = '550e8400-e29b-41d4-a716-446655440002';
const U3 = '550e8400-e29b-41d4-a716-446655440003';
const data = Buffer.from('minimal synthetic file bytes');
const digest = createHash('sha256').update(data).digest('hex');
function fixture(mediaType='image', options={}) {
  const claim = {
    media_id:U1,lease_token:U2,owner_account_id:U3,
    media_type:mediaType,storage_provider:'r2',
    mime_type:mediaType==='image'?'image/webp':'video/mp4',
    bucket_kind:mediaType==='image'?'images':'reels',
    object_key:mediaType==='image'?'posts/images/test.webp':'reels/test.mp4',
    size_bytes:data.length,purpose:mediaType==='image'?'post':'reel',
    expected_sha256:digest,status:'ready',deleted_at:null,account_status:'active',
    ...options.claim
  };
  const calls=[];
  let gotClaim=false;
  const db = { async query(sql,params) {
    calls.push({sql,params});
    if(sql.includes('basubasa_recover_r2_scan_v1')) return {rows:[{recovered:0}]};
    if(sql.includes('basubasa_claim_r2_scan_v1')) {
      if(gotClaim) return {rowCount:0,rows:[]};
      gotClaim=true;return {rowCount:1,rows:[claim]};
    }
    if(sql.includes('basubasa_complete_r2_scan_v1')) {
      if(options.commitError) throw Object.assign(new Error('unavailable'),{code:'08006'});
      return {rows:[{applied:options.leaseLost!==true}]};
    }
    if(sql.includes('basubasa_fail_r2_scan_v1')) {
      if(options.failError) throw new Error('fail write unknown');
      return {rows:[{applied:true}]};
    }
    throw new Error('Unexpected query');
  }};
  let reads=0, scans=0;
  const reader=async(media)=>{assert.equal(media.id, claim.media_id);reads++; if(options.readError)throw Object.assign(new Error('read'),{code:options.readError});return Buffer.from(options.content||data)};
  const scanImage=async()=>{scans++; if(options.scanError)throw Object.assign(new Error('scan'),{code:options.scanError});return options.scan || {decision:'candidate_clear',model:'omni-moderation-latest',flagged:false,triggered_categories:[]}};
  const scanVideo=async()=>{scans++;return options.scan || {decision:'review',model:'omni-moderation-latest',scan_type:'sampled_video_frames',triggered_categories:[],further_review_required:true,frames_scanned:4,review_frame_numbers:[],flagged_frame_numbers:[]}};
  return {claim,calls,db,reader,scanImage,scanVideo,
    port:makeRestrictedModerationTransaction({db,receiptRead:reader,scanImage,scanVideo}),
    get counts(){return {reads,scans}}};
}
test('factory rejects missing injection and unrecognized ports',()=>{
 assert.throws(()=>makeRestrictedModerationTransaction({}),/ScannerConfigurationInvalid/);
 assert.equal(isRestrictedModerationTransaction({runOne(){}}),false);
 assert.equal(isRestrictedModerationTransaction(fixture().port),true);
});
test('image scanned digest saved as clear with lease binding and without publication',async()=>{
 const f=fixture();const r=await f.port.runOne('image');
 assert.deepEqual(r,{status:'clear',mediaType:'image'});
 assert.deepEqual(f.counts,{reads:1,scans:1});
 assert.equal(f.calls.length,3);
 const q=f.calls[2];
 assert.match(q.sql,/basubasa_complete_r2_scan_v1/);
 assert.deepEqual(q.params.slice(0,4),[U1,U2,'clear',digest]);
 assert.equal(JSON.parse(q.params[4]).content_sha256,digest);
 assert.equal(f.calls.some(x=>/public_|delete|approval|publish/i.test(x.sql)),false);
 assert.deepEqual(await f.port.runOne('image'),{status:'empty',mediaType:'image'});
});
test('video candidate-clear response cannot fabricate review proof',async()=>{
 const f=fixture('video',{scan:{decision:'candidate_clear',model:'omni-moderation-latest',frames_scanned:3}});
 assert.equal((await f.port.runOne('video')).status,'failed');
 assert.match(f.calls[2].sql,/basubasa_fail_r2_scan_v1/);
});
test('valid video evidence stays in human review and includes exact frame lists',async()=>{
 const f=fixture('video');
 assert.equal((await f.port.runOne('video')).status,'review');
 assert.equal(f.calls[2].params[2],'review');
 const summary=JSON.parse(f.calls[2].params[4]);
 assert.deepEqual(summary.review_frame_numbers,[]);
 assert.deepEqual(summary.flagged_frame_numbers,[]);
 assert.equal(summary.further_review_required,true);
});
test('same-size content replacement cannot reach AI scan or completion',async()=>{
 const f=fixture('image',{content:Buffer.alloc(data.length,0x20)});
 assert.equal((await f.port.runOne('image')).status,'failed');
 assert.equal(f.counts.scans,0);
 assert.equal(f.calls.filter(x=>/basubasa_complete_r2_scan_v1/.test(x.sql)).length,0);
 assert.equal(f.calls.filter(x=>/basubasa_fail_r2_scan_v1/.test(x.sql)).length,1);
});
test('receipt error is a failed scan not an approval',async()=>{
 const f=fixture('video',{readError:'MissingReceipt'});
 const r=await f.port.runOne('video');
 assert.deepEqual(r,{status:'failed',mediaType:'video',reason:'MissingReceipt'});
 assert.equal(f.counts.scans,0);
});
test('quota failure is deferred through lease-bound failure API',async()=>{
 const f=fixture('image',{scanError:'DailyModerationCapReached'});
 assert.equal((await f.port.runOne('image')).status,'deferred');
 assert.deepEqual(f.calls[2].params,[U1,U2,'DailyModerationCapReached',true]);
});

test('private provider codes never enter persisted failure parameters or result',async()=>{
 for(const options of [{readError:'PrivateSyntheticIdentifierABC123'},
                       {scanError:'PrivateSyntheticIdentifierABC123'}]){
  const f=fixture('image',options);const result=await f.port.runOne('image');
  assert.equal(result.status,'failed');assert.equal(result.reason,'ScannerReadOrModelFailure');
  assert.deepEqual(f.calls[2].params,[U1,U2,'ScannerReadOrModelFailure',false]);
  assert.equal(JSON.stringify({result,calls:f.calls}).includes('PrivateSyntheticIdentifierABC123'),false);
  assert.equal(f.calls.some(x=>x.sql.includes('basubasa_complete_r2_scan')),false);
 }
});
test('unknown commit is never followed by a failure update or a duplicate commit',async()=>{
 const f=fixture('image',{commitError:true});
 await assert.rejects(f.port.runOne('image'),{code:'ScannerResultCommitUncertain'});
 assert.equal(f.calls.length,3);
});
test('lost-lease response is not retried and never publishes',async()=>{
 const f=fixture('image',{leaseLost:true});
 await assert.rejects(f.port.runOne('image'),{code:'ScannerResultCommitUncertain'});
 assert.equal(f.calls.length,3);
});
test('malformed media identity fails closed before reading bytes',async()=>{
 const f=fixture('image',{claim:{storage_provider:'local'}});
 await assert.rejects(f.port.runOne('image'),{code:'ScannerClaimInvalid'});
 assert.deepEqual(f.counts,{reads:0,scans:0});
});
test('invalid media type never queries database',async()=>{
 const f=fixture();await assert.rejects(f.port.runOne('audio'),{code:'ScannerMediaTypeInvalid'});
 assert.equal(f.calls.length,0);
});
test('invalid image decision fails into lease-bound retry',async()=>{
 const f=fixture('image',{scan:{decision:'unsafe_clear',model:'omni-moderation-latest'}});
 assert.equal((await f.port.runOne('image')).status,'failed');
 assert.match(f.calls[2].sql,/basubasa_fail_r2_scan_v1/);
});
test('invalid video frame evidence cannot persist review',async()=>{
 const f=fixture('video',{scan:{decision:'review',model:'omni-moderation-latest',frames_scanned:0}});
 assert.equal((await f.port.runOne('video')).status,'failed');
 assert.match(f.calls[2].sql,/basubasa_fail_r2_scan_v1/);
});

test('candidate clear with missing flag cannot be stored as clearance',async()=>{
 const f=fixture('image',{scan:{decision:'candidate_clear',model:'omni-moderation-latest'}});
 assert.equal((await f.port.runOne('image')).status,'failed');
 assert.match(f.calls[2].sql,/basubasa_fail_r2_scan_v1/);
});
test('flagged candidate clear is never persisted as clean',async()=>{
 const f=fixture('image',{scan:{decision:'candidate_clear',model:'omni-moderation-latest',flagged:true,triggered_categories:['sexual']}});
 assert.equal((await f.port.runOne('image')).status,'failed');
 assert.match(f.calls[2].sql,/basubasa_fail_r2_scan_v1/);
});
test('child category after position 32 is retained in actual restricted completion payload',async()=>{
 const categories=Array.from({length:33},(_,i)=>'other-'+i).concat('sexual/minors');
 const f=fixture('image',{scan:{decision:'review',model:'omni-moderation-latest',flagged:true,triggered_categories:categories}});
 assert.equal((await f.port.runOne('image')).status,'review');
 assert.deepEqual(JSON.parse(f.calls[2].params[4]).triggered_categories,categories);
});
