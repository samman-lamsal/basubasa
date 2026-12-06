'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {Readable}=require('node:stream');
const {createHash}=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const {makeAttestedWorkerRead}=require('../review_proposals/r2ScannerWorkerComposition_REVIEW_ONLY.cjs');
const {makeRestrictedModerationTransaction}=require('../review_proposals/r2RestrictedModerationTransaction_REVIEW_ONLY.cjs');
const id='550e8400-e29b-41d4-a716-446655440001';
const owner='550e8400-e29b-41d4-a716-446655440002';
const token='550e8400-e29b-41d4-a716-446655440003';
const key=`reels/thumbnails/${id}.webp`;
const body=Buffer.concat([Buffer.from('RIFF'),Buffer.alloc(4),Buffer.from('WEBP'),Buffer.from('thumbnail-test')]);
const sha=createHash('sha256').update(body).digest('hex');
function setup({bucket='reels',replace=false}={}){
  const claim={media_id:id,lease_token:token,owner_account_id:owner,media_type:'image',
    storage_provider:'r2',mime_type:'image/webp',size_bytes:body.length,object_key:key,
    purpose:'reel',status:'ready',deleted_at:null,account_status:'active',
    expected_sha256:sha,bucket_kind:bucket};
  const calls={receipt:0,head:0,get:0,scan:0,complete:0,fail:0};
  const readerPool={async connect(){return {async query(q){
    if(q==='BEGIN READ ONLY'||q.startsWith('SET LOCAL ROLE')||q==='COMMIT')return {};
    if(q.includes('pg_catalog.pg_roles'))return {rowCount:1,rows:[{role:'basubasa_r2_scan_receipt_reader',
      login:'basubasa_r2_scan_receipt_login',read_only:'on',rolsuper:false,rolcreatedb:false,
      rolcreaterole:false,rolreplication:false,rolbypassrls:false,rolcanlogin:false}]};
    if(q.includes('FROM public.basubasa_r2_upload_attempts_review_v1')){
      calls.receipt++;return {rowCount:1,rows:[{media_id:id,owner_account_id:owner,
        bucket_kind:bucket,object_key:key,expected_bytes:body.length,
        expected_sha256:sha,content_type:'image/webp',observed_etag:'"immut"'}]};
    }throw Error('unexpected reader SQL');
  },release(){}};}};
  const r2={async headObject(args){calls.head++;assert.deepEqual(args,{kind:'reels',key});
    return {ContentLength:body.length,ContentType:'image/webp',ETag:'"immut"'};},
    async getObject(args){calls.get++;assert.deepEqual(args,{kind:'reels',key,ifMatch:'"immut"'});
      return {ContentLength:body.length,ContentType:'image/webp',ETag:'"immut"',
        Body:Readable.from([replace ? Buffer.alloc(body.length,8) : body])};}};
  const read=makeAttestedWorkerRead({workerPool:readerPool,webPool:{},r2});
  const db={async query(q,params){
    if(q.includes('recover_r2_scan_v1'))return {rows:[{recovered:0}]};
    if(q.includes('claim_r2_scan_v1'))return {rowCount:1,rows:[claim]};
    if(q.includes('complete_r2_scan_v1')){calls.complete++;
      assert.deepEqual(params.slice(0,4),[id,token,'clear',sha]);
      return {rows:[{applied:true}]};}
    if(q.includes('fail_r2_scan_v1')){calls.fail++;return {rows:[{applied:true}]};}
    throw Error('unexpected writer SQL');
  }};
  const tx=makeRestrictedModerationTransaction({db,receiptRead:read,
    async scanImage(bytes,media){calls.scan++;assert.equal(media.id,id);
      assert.equal(media.purpose,'reel');assert.deepEqual(bytes,body);
      return {decision:'candidate_clear',model:'omni-moderation-latest',flagged:false,
        triggered_categories:[]};},
    async scanVideo(){throw Error('no video');}});
  return {calls,tx};
}
test('attested Reel thumbnail uses reels bucket, then lease-bound clear without publication',async()=>{
  const {calls,tx}=setup();
  assert.deepEqual(await tx.runOne('image'),{status:'clear',mediaType:'image'});
  assert.deepEqual(calls,{receipt:1,head:2,get:1,scan:1,complete:1,fail:0});
});
test('thumbnail with images-bucket claim rejected before any receipt or R2 operations',async()=>{
  const {calls,tx}=setup({bucket:'images'});
  await assert.rejects(tx.runOne('image'),/ScannerClaimInvalid/);
  assert.equal(calls.receipt,0);assert.equal(calls.get,0);
});
test('reel thumbnail replacement of equal length never gets AI clearance',async()=>{
  const {calls,tx}=setup({replace:true});
  assert.equal((await tx.runOne('image')).status,'failed');
  assert.equal(calls.scan,0);assert.equal(calls.complete,0);assert.equal(calls.fail,1);
});
test('database finalizer purpose-bucket contract includes both image families',()=>{
  const sql=fs.readFileSync(path.join(__dirname,'../review_proposals/20261020_restricted_r2_moderation_lease_REVIEW_ONLY.sql'),'utf8');
  assert.match(sql,/m\.purpose='reel' AND r\.bucket_kind='reels'/);
  assert.match(sql,/m\.purpose IN \('post','avatar'\) AND r\.bucket_kind='images'/);
  assert.match(sql,/p_status='review'/);
  assert.doesNotMatch(sql, /public_delivery_approved_at\s*=/);
});
