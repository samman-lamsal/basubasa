'use strict';
// Exercises the ACTUAL existing R2 receipt-bound reader with fake Postgres
// and an in-memory conditional R2 backend. Never contacts real storage/DB.
const test = require('node:test');
const assert = require('node:assert/strict');
const {Readable} = require('node:stream');
const {createHash} = require('node:crypto');
const {makeAttestedWorkerRead} = require('../review_proposals/r2ScannerWorkerComposition_REVIEW_ONLY.cjs');
const {makeRestrictedModerationTransaction} = require('../review_proposals/r2RestrictedModerationTransaction_REVIEW_ONLY.cjs');
const id='550e8400-e29b-41d4-a716-446655440001';
const owner='550e8400-e29b-41d4-a716-446655440002';
const token='550e8400-e29b-41d4-a716-446655440003';
const bytes=Buffer.concat([Buffer.from('RIFF'),Buffer.alloc(4),Buffer.from('WEBP'),Buffer.from('safe synthetic')]);
const sha=createHash('sha256').update(bytes).digest('hex');
function fixture({replace=false}={}) {
  const key=`posts/images/${id}.webp`;
  const claim={media_id:id,lease_token:token,owner_account_id:owner,
    storage_provider:'r2',status:'ready',deleted_at:null,account_status:'active',
    media_type:'image',mime_type:'image/webp',purpose:'post',object_key:key,
    bucket_kind:'images',expected_sha256:sha,size_bytes:bytes.length};
  const calls={role:0,receipt:0,head:0,get:0,scans:0,complete:0,fail:0};
  const workerPool={async connect(){return {async query(sql,params){
    if(sql==='BEGIN READ ONLY'||sql.startsWith('SET LOCAL ROLE')||sql==='COMMIT') return {rowCount:0};
    if(sql.includes('pg_catalog.pg_roles')) {calls.role++;
      return {rowCount:1,rows:[{role:'basubasa_r2_scan_receipt_reader',
        login:'basubasa_r2_scan_receipt_login',read_only:'on',rolcanlogin:false,
        rolsuper:false,rolcreatedb:false,rolcreaterole:false,
        rolreplication:false,rolbypassrls:false}]};}
    if(sql.includes('FROM public.basubasa_r2_upload_attempts_review_v1')){
      calls.receipt++;assert.deepEqual(params,[id]);
      return {rowCount:1,rows:[{media_id:id,owner_account_id:owner,
        bucket_kind:'images',object_key:key,expected_bytes:bytes.length,
        expected_sha256:sha,content_type:'image/webp',observed_etag:'"etag"'}]};
    }
    throw new Error('Unexpected restricted receipt SQL');
  },release(){}};}};
  const r2={async headObject(p){calls.head++;assert.deepEqual(p,{kind:'images',key});
      return {ContentLength:bytes.length,ContentType:'image/webp',ETag:'"etag"'};},
    async getObject(p){calls.get++;assert.deepEqual(p,{kind:'images',key,ifMatch:'"etag"'});
      return {ContentLength:bytes.length,ContentType:'image/webp',ETag:'"etag"',
        Body:Readable.from([replace?Buffer.alloc(bytes.length):bytes])};}};
  const db={async query(sql,params){
    if(sql.includes('recover_r2_scan_v1'))return {rows:[{recovered:0}]};
    if(sql.includes('claim_r2_scan_v1'))return {rowCount:1,rows:[claim]};
    if(sql.includes('complete_r2_scan_v1')){calls.complete++;
      assert.deepEqual(params.slice(0,4),[id,token,'clear',sha]);
      return {rows:[{applied:true}]};}
    if(sql.includes('fail_r2_scan_v1')){calls.fail++;return {rows:[{applied:true}]};}
    throw new Error('Unexpected scanner writer SQL');
  }};
  const reader=makeAttestedWorkerRead({workerPool,webPool:{query(){}},r2});
  const transaction=makeRestrictedModerationTransaction({db,receiptRead:reader,
    async scanImage(buffer,media){calls.scans++;
      assert.equal(media.id,id);assert.equal(buffer.subarray(0,4).toString(),'RIFF');
      return {model:'omni-moderation-latest',decision:'candidate_clear',flagged:false,triggered_categories:[]};},
    async scanVideo(){throw new Error('Unexpected video scanner invocation');}});
  return {calls,transaction};
}
test('actual attested receipt + GET HEAD + scan + completion passes a canonical media.id',async()=>{
  const {calls,transaction}=fixture();
  assert.deepEqual(await transaction.runOne('image'),{status:'clear',mediaType:'image'});
  assert.equal(calls.role,1);assert.equal(calls.receipt,1);
  assert.equal(calls.head,2);assert.equal(calls.get,1);
  assert.equal(calls.scans,1);assert.equal(calls.complete,1);assert.equal(calls.fail,0);
});
test('R2 byte substitution cannot produce a scan or a clearance',async()=>{
  const {calls,transaction}=fixture({replace:true});
  assert.equal((await transaction.runOne('image')).status,'failed');
  assert.equal(calls.scans,0);assert.equal(calls.complete,0);assert.equal(calls.fail,1);
});
