'use strict';
// In-memory storage lifecycle regression; no network, PostgreSQL, user data,
// active server, public URL or deletion. Run only from the reconciled source.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {createPrivateImageFakeStore}=require('../review_proposals/r2PrivateImageLifecycleFakeStore_REVIEW_ONLY.cjs');
const {createAttestedJournaledUpload}=require('../review_proposals/r2CreateOnlyJournalUpload_REVIEW_ONLY.cjs');
const {confirmPrivateReceipt}=require('../backend/services/r2ImagePrivateReceiptReview');
const {isEnabledFor}=require('../backend/services/r2AttestedImageRouteReview');
const ACCOUNT='13a8a3f2-d38e-4118-a3ad-9591a116d37d';
const MEDIA='9af29e38-09d1-4656-a62d-31ad6b392957';
const ATTEMPT='4ba1d091-b879-49d9-bb23-46e62fd1a3c3';
const KEY=`posts/images/${MEDIA}.webp`;
const DATA=Buffer.from('synthetic private content, not actual encoded media');
function journal(){
  const records=[];
  return {
    records,
    async reserve(a){records.push('reserve');assert.equal(a.mediaId,MEDIA);},
    async markPossiblyWritten(id){records.push('possibly_written');assert.equal(id,ATTEMPT);return {attempt_id:id,state:'possibly_written'};},
    async markVerified(id,etag,bytes){records.push('verified');assert.equal(id,ATTEMPT);assert.ok(etag);assert.equal(bytes,DATA.length);},
    async markNeedsReconciliation(id){records.push('reconcile');assert.equal(id,ATTEMPT);}
  };
}
async function withAttempt(fn){
  const folder=await fs.mkdtemp(path.join(os.tmpdir(),'basubasa-private-scratch-'));
  const filePath=path.join(folder,'synthetic.webp');
  await fs.writeFile(filePath,DATA,{mode:0o600});
  const attempt=Object.freeze({attemptId:ATTEMPT,mediaId:MEDIA,ownerAccountId:ACCOUNT,
    kind:'images',key:KEY,filePath,contentType:'image/webp',expectedBytes:DATA.length,
    expectedSha256:crypto.createHash('sha256').update(DATA).digest('hex')});
  try{return await fn(attempt,filePath);}finally{await fs.rm(folder,{recursive:true,force:true});}
}
function privateAttached(){
  return {deliveryApproved:false,physicalDeletionAuthorized:false,
    media:{id:MEDIA,owner_account_id:ACCOUNT,storage_provider:'r2',object_key:KEY,
      media_type:'image',purpose:'post',mime_type:'image/webp',status:'ready',
      public_delivery_status:'pending',public_delivery_approved_at:null,size_bytes:DATA.length,
      width:16,height:16,created_at:'2026-10-20T00:00:00Z'}};
}
test('source release latch remains disabled',()=>assert.equal(isEnabledFor({cloudFirst:true,accountId:ACCOUNT,accountType:'normal'}),false));
test('create-only private write, conditional full SHA readback, journal verify, never publish',()=>withAttempt(async attempt=>{
 const r2=createPrivateImageFakeStore();const j=journal();
 const result=await createAttestedJournaledUpload({journal:j,r2,attempt,verification:'conditional_readback'});
 assert.equal(result.state,'verified');
 assert.deepEqual(j.records,['reserve','possibly_written','verified']);
 assert.deepEqual(r2.events(),['PUT','HEAD','HEAD','GET','HEAD']);
 assert.equal(r2.observe(KEY).sha256,attempt.expectedSha256);
 assert.equal(typeof r2.deleteObject,'undefined');
 assert.equal(typeof r2.publicUrl,'undefined');
 const receipt=confirmPrivateReceipt({attached:privateAttached(),mediaId:MEDIA,ownerAccountId:ACCOUNT,
   objectKey:KEY,purpose:'post_image',bytes:DATA.length,width:16,height:16});
 assert.equal(receipt.public_delivery_status,'pending');
}));
test('successful private upload cannot be interpreted as public approval',()=>{
 const attached=privateAttached();
 assert.throws(()=>confirmPrivateReceipt({attached:{...attached,deliveryApproved:true},mediaId:MEDIA,
   ownerAccountId:ACCOUNT,objectKey:KEY,purpose:'post_image',bytes:DATA.length,width:16,height:16}),
   e=>e.code==='R2_UPLOAD_RECONCILIATION_REQUIRED');
 assert.throws(()=>confirmPrivateReceipt({attached:{...attached,media:{...attached.media,public_delivery_status:'approved'}},mediaId:MEDIA,
   ownerAccountId:ACCOUNT,objectKey:KEY,purpose:'post_image',bytes:DATA.length,width:16,height:16}),
   e=>e.code==='R2_UPLOAD_RECONCILIATION_REQUIRED');
});
for(const [name,fault] of [
 ['ambiguous write acknowledgment','ack_lost_after_write'],
 ['corrupted conditional readback','wrong_get_bytes'],
 ['interrupted conditional readback','get_interrupted'],
 ['incorrect HEAD length','wrong_head_size']
]){
 test(`${name} retains private key and sends journal to reconciliation, never retries/deletes`,()=>withAttempt(async attempt=>{
  const r2=createPrivateImageFakeStore({fault});const j=journal();
  await assert.rejects(createAttestedJournaledUpload({journal:j,r2,attempt,verification:'conditional_readback'}),
   e=>e.code==='R2_UPLOAD_RECONCILIATION_REQUIRED');
  assert.deepEqual(j.records,['reserve','possibly_written','reconcile']);
  assert.ok(r2.observe(KEY));
  assert.equal(r2.events().filter(e=>e==='PUT').length,1);
  assert.equal(typeof r2.deleteObject,'undefined');
 }));
}
test('create-only key cannot be claimed by two attempts',async()=>{
 const r2=createPrivateImageFakeStore();
 await r2.uploadBuffer({kind:'images',key:KEY,buffer:DATA,contentType:'image/webp'});
 await assert.rejects(r2.uploadBuffer({kind:'images',key:KEY,buffer:DATA,contentType:'image/webp'}),
  e=>e.code==='SCRATCH_PRIVATE_R2_REFUSED');
 assert.deepEqual(r2.events(),['PUT']);
});
test('noncanonical object keys and wrong media buckets are rejected without writes',async()=>{
 const r2=createPrivateImageFakeStore();
 await assert.rejects(r2.uploadBuffer({kind:'reels',key:KEY,buffer:DATA,contentType:'image/webp'}));
 await assert.rejects(r2.uploadBuffer({kind:'images',key:'../escape.webp',buffer:DATA,contentType:'image/webp'}));
 assert.deepEqual(r2.events(),[]);
});
test('wrong conditional ETag cannot retrieve content',async()=>{
 const r2=createPrivateImageFakeStore();
 await r2.uploadBuffer({kind:'images',key:KEY,buffer:DATA,contentType:'image/webp'});
 await assert.rejects(r2.getObject({kind:'images',key:KEY,ifMatch:'"wrong"'}));
 assert.deepEqual(r2.events(),['PUT']);
});
