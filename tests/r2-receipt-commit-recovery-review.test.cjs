'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {inspectUncertainReceipt:inspect}=require('../review_proposals/r2ReceiptCommitRecovery_REVIEW_ONLY.cjs');
const observationId='80d23f4a-b6c7-4ef0-b927-99306d04ac63';
const attemptId='18f8226d-57f4-4b68-8e06-5ea607220591';
const expected=Object.freeze({kind:'images',key:'posts/images/pinned.webp',bytes:270,
 sha256:'4c80e384cad6ed347307616f1017b0e52321cd53c30b1ba7a56fcd1b5db4f9c6',etag:'"evidence-etag"'});
const record=Object.freeze({observation_id:observationId,attempt_id:attemptId,
 bucket_kind:expected.kind,object_key:expected.key,observed_bytes:String(expected.bytes),
 observed_sha256:expected.sha256,observed_etag:expected.etag,
 evidence_result:'CONTENT_MATCHED_AT_OBSERVATION',version_pinned:false,
 deletion_authorized:false,publication_authorized:false,
 recorded_at:'2026-10-17T14:33:47.417Z',journal_attempt_id:attemptId,
 journal_kind:expected.kind,journal_key:expected.key,
 journal_bytes:String(expected.bytes),journal_sha256:expected.sha256,
 journal_etag:expected.etag,journal_state:'verified'});
function env(rows=[record],failure) {
 const calls=[];return {calls,db:{async query(sql,args) {
 calls.push({sql,args});if(failure) throw failure;
 return {rowCount:rows.length,rows};
 }}};
}
const call=(e,args={})=>inspect({db:e.db,observationId,attemptId,expected,...args});
const refusal=async (e,args)=>assert.rejects(call(e,args),x=>x?.code==='R2_READBACK_RECEIPT_RECONCILE_REQUIRED');
const noPowers=r=>{for(const p of ['versionPinned','deletionAuthorized','publicationAuthorized','retryAuthorized','physicalDeleteAuthorized','objectCurrentlyVerified'])assert.equal(r[p],false,p);};
test('uncertain commit receipt recovery uses one SELECT and original pinned identity',async()=>{
 const e=env();const r=await call(e);assert.equal(r.result,'MATCHING_DATABASE_ASSERTION_FOUND');
 assert.equal(r.recordedAt,record.recorded_at);assert.equal(r.receiptRecorded,true);noPowers(r);
 assert.equal(e.calls.length,1);assert.deepEqual(e.calls[0].args,[observationId]);
 assert.match(e.calls[0].sql,/LEFT JOIN public\.basubasa_r2_upload_attempts_review_v1/);
 assert.doesNotMatch(e.calls[0].sql,/\b(UPDATE|INSERT|DELETE|ALTER|GRANT|CREATE|FOR UPDATE)\b/i);
});
test('unknown committed outcome: no receipt visible never triggers retry or positive assurance',async()=>{
 const e=env([]);const r=await call(e);assert.equal(r.result,'NO_DURABLE_RECEIPT_VISIBLE');
 assert.equal(r.manualReviewRequired,true);assert.equal(r.receiptRecorded,false);noPowers(r);
});
test('reconciled journal state preserves historical record but forces manual review',async()=>{
 const e=env([{...record,journal_state:'reconcile_required'}]);
 const r=await call(e);assert.equal(r.result,'HISTORICAL_RECEIPT_JOURNAL_RECONCILE_REQUIRED');
 assert.equal(r.manualReviewRequired,true);noPowers(r);
});
test('verified and attached journal both remain historic assertions only',async()=>{
 for(const state of ['verified','attached']){const r=await call(env([{...record,journal_state:state}]));assert.equal(r.manualReviewRequired,false);noPowers(r);}
});
test('input authorization requires original UUID, SHA, byte length, bucket and key',async()=>{
 for(const bad of [{observationId:'bad'},{attemptId:'bad'},
  {expected:{...expected,key:'../bad'}},{expected:{...expected,sha256:'BAD'}},
  {expected:{...expected,bytes:50000001}},{expected:{...expected,kind:'other'}},
  {expected:{...expected,etag:'invalid\n'}}]){
  const e=env();await refusal(e,bad);assert.equal(e.calls.length,0);
 }
});
test('receipt identity mismatch is never accepted',async()=>{
 for(const [k,v] of [['observation_id','18f8226d-57f4-4b68-8e06-5ea607220591'],
  ['attempt_id',observationId],['bucket_kind','reels'],['object_key','posts/other'],
  ['observed_bytes',271],['observed_sha256','a'.repeat(64)],['observed_etag','"new"'],
  ['evidence_result','INFERRED'],['version_pinned',true],['deletion_authorized',true],
  ['publication_authorized',true],['recorded_at','invalid']]){
  await refusal(env([{...record,[k]:v}]));
 }
});
test('journal mismatch and missing journal are always refused',async()=>{
 for(const [k,v] of [['journal_attempt_id',null],['journal_kind','reels'],
  ['journal_key','changed'],['journal_bytes',271],['journal_sha256','a'.repeat(64)],
  ['journal_etag','"changed"'],['journal_state','reserved']]){
  await refusal(env([{...record,[k]:v}]));
 }
});
test('malformed row counts or ambiguous duplicate results refuse',async()=>{
 const odd=env([record,record]);await refusal(odd);
 for(const rowCount of [null,'1',-1]){const e=env();e.db.query=async()=>({rowCount,rows:[record]});await refusal(e);}
});
test('database network failures preserve uncertain commit, never report success',async()=>{
 const e=env([],new Error('connection ended during recovery'));
 await assert.rejects(call(e),x=>x.code==='R2_READBACK_RECEIPT_RECONCILE_REQUIRED' && x.cause?.message==='connection ended during recovery');
});
test('module is unmounted; active media delete and R2 paths remain fenced',()=>{
 const root=path.join(__dirname,'..');
 const s=fs.readFileSync(path.join(root,'review_proposals/r2ReceiptCommitRecovery_REVIEW_ONLY.cjs'),'utf8');
 assert.doesNotMatch(s,/DeleteObjectCommand|PutObjectCommand|deleteObject\(|putObject\(|unlink\(/);
 for(const file of ['backend/services/mediaCleanupObjectRemover.js',
  'backend/routes/media.js','backend/routes/reels.js']){
  const src=fs.readFileSync(path.join(root,file),'utf8');
  assert.doesNotMatch(src,/r2ReceiptCommitRecovery_REVIEW_ONLY/);
 }
 const remover=fs.readFileSync(path.join(root,'backend/services/mediaCleanupObjectRemover.js'),'utf8');
 assert.match(remover,/MEDIA_LEASE_PROTOCOL_UNACCEPTED/);
});
