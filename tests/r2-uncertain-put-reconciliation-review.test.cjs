'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const {reconcilePossiblyWritten}=require('../review_proposals/r2UncertainPutReconciliation_REVIEW_ONLY.cjs');
const dir=path.join(__dirname,'..');
const DATA=Buffer.from('isolated upload journal test body');
const original=Object.freeze({attemptId:'11111111-1111-4111-8111-111111111111',
  mediaId:'22222222-2222-4222-8222-222222222222',
  ownerAccountId:'33333333-3333-4333-8333-333333333333',
  kind:'images',key:'posts/images/22222222-2222-4222-8222-222222222222.webp',
  expectedBytes:DATA.length,expectedSha256:crypto.createHash('sha256').update(DATA).digest('hex'),
  contentType:'image/webp'});
const etag='"test-observation-etag"';
function row(o=original) {return {attempt_id:o.attemptId,media_id:o.mediaId,
  owner_account_id:o.ownerAccountId,bucket_kind:o.kind,object_key:o.key,
  expected_bytes:String(o.expectedBytes),expected_sha256:o.expectedSha256,
  content_type:o.contentType,state:'possibly_written',observed_etag:null,observed_bytes:null};}
function storage({bytes=DATA,changed=false,missing=false}={}) {
  const calls=[];
  const meta=(etagValue=etag)=>({ContentLength:bytes.length,ETag:etagValue,ContentType:'image/webp'});
  return {calls,async headObject(args){calls.push(['head',args]);
    if(missing) {const e=new Error('Not Found');e.$metadata={httpStatusCode:404};throw e;}
    return meta(changed && calls.length===3?'"changed"':etag);
  },async getObject(args){calls.push(['get',args]);return {...meta(),Body:(async function*(){yield bytes;})()};},
  async uploadBuffer(){throw Error('MUST NEVER PUT');},
  async deleteObject(){throw Error('MUST NEVER DELETE');}};
}
function fakeDb({selectRow=row(),updatedRow=null,selectError,updateError,updateCount}={}) {
  const calls=[];
  const db={calls,async query(sql,params){calls.push({sql,params});
    if(/^SELECT /.test(sql)) {if(selectError)throw selectError;
      return selectRow?{rowCount:1,rows:[selectRow]}:{rowCount:0,rows:[]};}
    if(/^UPDATE /.test(sql)){if(updateError) throw updateError;
      if(updateCount===0)return {rowCount:0,rows:[]};
      return {rowCount:1,rows:[updatedRow||{...selectRow,state:'verified',
        observed_etag:params[8],observed_bytes:String(original.expectedBytes)}]};}
    throw Error('Unexpected query: '+sql);
  }};return db;
}
function run(db=fakeDb(),r2=storage(),opts={}) {
  return reconcilePossiblyWritten({db,r2,original,...opts});
}
const expectedRejection=(p)=>assert.rejects(p,e=>e.code==='R2_UNCERTAIN_PUT_RECONCILIATION_REQUIRED');
test('genuine conditional HEAD GET HEAD readback advances only exact reserved journal',async()=>{
  const db=fakeDb(),r2=storage();const output=await run(db,r2);
  assert.equal(output.result,'UNCERTAIN_PUT_CONTENT_OBSERVED_JOURNAL_VERIFIED');
  assert.deepEqual(r2.calls.map(x=>x[0]),['head','get','head']);
  assert.equal(r2.calls[1][1].ifMatch,etag);
  assert.equal(db.calls.length,2);
  assert.match(db.calls[1].sql,/state='possibly_written'/);
  assert.match(db.calls[1].sql,/observed_etag IS NULL/);
  assert.equal(output.versionPinned,false);
  for(const key of ['deletionAuthorized','publicationAuthorized','physicalDeleteAuthorized','retryPutAuthorized','attachAuthorized'])assert.equal(output[key],false);
  assert.equal(output.manualReviewRequired,true);
});
test('invalid pinned identity fails before database or storage',async()=>{
  const db=fakeDb(),r2=storage();
  await expectedRejection(run(db,r2,{original:{...original,key:'../escape'}}));
  assert.equal(db.calls.length,0);assert.equal(r2.calls.length,0);
});
test('missing journal refuses without touching storage or updating',async()=>{
  const db=fakeDb({selectRow:null}),r2=storage();await expectedRejection(run(db,r2));
  assert.equal(db.calls.length,1);assert.equal(r2.calls.length,0);
});
test('journal identity conflict refuses before remote readback',async()=>{
  const db=fakeDb({selectRow:{...row(),owner_account_id:'44444444-4444-4444-8444-444444444444'}}),r2=storage();
  await expectedRejection(run(db,r2));assert.equal(db.calls.length,1);assert.equal(r2.calls.length,0);
});
test('already verified attempt is not written again after acknowledgement ambiguity',async()=>{
  const db=fakeDb({selectRow:{...row(),state:'verified',observed_etag:etag,observed_bytes:String(DATA.length)}}),r2=storage();
  await expectedRejection(run(db,r2));assert.equal(db.calls.length,1);assert.equal(r2.calls.length,0);
});
test('unobserved reserved attempt is never re-PUT or adopted',async()=>{
  const db=fakeDb({selectRow:{...row(),state:'reserved'}}),r2=storage();
  await expectedRejection(run(db,r2));assert.equal(db.calls.length,1);assert.equal(r2.calls.length,0);
});
test('missing cloud object is not treated as proof PUT failed',async()=>{
  const db=fakeDb(),r2=storage({missing:true});await expectedRejection(run(db,r2));
  assert.equal(db.calls.length,1);assert.deepEqual(r2.calls.map(x=>x[0]),['head']);
});
test('remote hash mismatch does not write journal verification',async()=>{
  const db=fakeDb(),r2=storage({bytes:Buffer.from('wrong')}),result=run(db,r2);
  await expectedRejection(result);assert.equal(db.calls.length,1);
});
test('remote ETag changed during verification does not transition',async()=>{
  const db=fakeDb(),r2=storage({changed:true});await expectedRejection(run(db,r2));
  assert.equal(db.calls.length,1);
});
test('missing CAS transition does not fabricate success',async()=>{
  const db=fakeDb({updateCount:0});await expectedRejection(run(db,storage()));assert.equal(db.calls.length,2);
});
test('uncertain CAS acknowledgement does not retry UPDATE',async()=>{
  const db=fakeDb({updateError:new Error('connection lost after COMMIT')});
  await expectedRejection(run(db,storage()));assert.equal(db.calls.length,2);
});
test('malformed or overprivileged injected readback cannot advance state',async()=>{
  const db=fakeDb();const readback=async()=>({...observation(),deletionAuthorized:true});
  await expectedRejection(run(db,storage(),{readback}));assert.equal(db.calls.length,1);
});
test('conflicting database RETURNING cannot be accepted',async()=>{
  const db=fakeDb({updatedRow:{...row(),state:'verified',observed_etag:'"different"',observed_bytes:String(DATA.length)}});
  await expectedRejection(run(db,storage()));assert.equal(db.calls.length,2);
});
test('new review code is unmounted and contains no PUT/DELETE/credentials',()=>{
  const p=path.join(dir,'review_proposals/r2UncertainPutReconciliation_REVIEW_ONLY.cjs');
  const src=fs.readFileSync(p,'utf8');
  assert.doesNotMatch(src,/\b(?:PutObjectCommand|DeleteObjectCommand|process\.env|dotenv)\b/);
  assert.match(src,/module\.exports/);
  for(const route of ['backend/routes/media.js','backend/routes/reels.js','backend/routes/storyVideoUploads.js']) {
    assert.doesNotMatch(fs.readFileSync(path.join(dir,route),'utf8'),/r2UncertainPutReconciliation_REVIEW_ONLY/);
  }
  assert.match(fs.readFileSync(path.join(dir,'backend/services/mediaCleanupObjectRemover.js'),'utf8'),/PhysicalDeletionRequiresAcceptedLeaseProtocol/);
});
function observation(){return {result:'CONTENT_MATCHED_AT_OBSERVATION',kind:original.kind,key:original.key,
 expectedBytes:original.expectedBytes,sha256:original.expectedSha256,observedEtag:etag,
 versionPinned:false,deletionAuthorized:false,publicationAuthorized:false};}
