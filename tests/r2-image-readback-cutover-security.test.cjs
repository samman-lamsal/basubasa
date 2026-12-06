'use strict';
// Focused offline security regression for source-DISABLED image/avatar migration.
// No PostgreSQL, Cloudflare R2, SDK credentials, network or media deletion.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const vm = require('node:vm');
const {createAttestedJournaledUpload} = require('../review_proposals/r2CreateOnlyJournalUpload_REVIEW_ONLY.cjs');
const route = require('../backend/services/r2AttestedImageRouteReview.js');
const ROOT=path.resolve(__dirname,'..');
const ID='8f96d955-cc3e-4d86-b877-531bd279e09f';
const ATTEMPT='2aae8f43-83e3-4d81-9fcd-3b15ac7259c8';
const OWNER='fa3b790d-cc3d-4fd7-8fb8-f6d2ec2265e6';
async function fixture(run){
  const folder=await fsp.mkdtemp(path.join(os.tmpdir(),'basubasa-readback-'));
  const file=path.join(folder,'sample.webp');const bytes=Buffer.from('source-only expected WebP bytes');
  await fsp.writeFile(file,bytes,{mode:0o600});
  try{return await run({file,bytes});}finally{await fsp.rm(folder,{recursive:true,force:true});}
}
function mock({bytes,file,kind='images',key=`posts/images/${ID}.webp`,changed=false,corrupt=false,range=false,broken=false,wrongType=false}={}) {
  const calls=[]; const etag='"created-only"';let heads=0;
  const attempt={attemptId:ATTEMPT,mediaId:ID,ownerAccountId:OWNER,kind,key,filePath:file,
    contentType:'image/webp',expectedBytes:bytes.length,
    expectedSha256:crypto.createHash('sha256').update(bytes).digest('hex')};
  const journal={
    async reserve(){calls.push('reserve');},
    async markPossiblyWritten(){calls.push('sending');},
    async markVerified(){calls.push('verified');},
    async markNeedsReconciliation(){calls.push('reconcile');},
    async confirmAttachedInTransaction(){} // Not called by direct upload
  };
  const r2={
    async uploadBuffer(data){calls.push('PUT');assert.equal(data.key,key);assert.deepEqual(data.buffer,bytes);return {provider:'r2',key};},
    async headObject(){calls.push('HEAD');heads++;return {ContentLength:bytes.length,ETag:changed&&heads===3?'"different"':etag,ContentType:'image/webp'};},
    async getObject({ifMatch}){calls.push('GET');assert.equal(ifMatch,etag);
      return {ContentLength:bytes.length,ContentType:wrongType?'text/plain':'image/webp',ETag:etag,
      ...(range?{ContentRange:`bytes 0-${bytes.length-1}/${bytes.length}`}:{ }),
      Body:(async function*(){if(broken)throw Error('network cutoff');yield corrupt?Buffer.alloc(bytes.length,0):bytes;})()};},
    async deleteObject(){assert.fail('no delete');},async uploadFile(){assert.fail('no second PUT')}
  };
  return {r2,journal,attempt,calls};
}
async function run(f,options={}){
  const m=mock({...f,...options});
  const task=createAttestedJournaledUpload({r2:m.r2,journal:m.journal,attempt:m.attempt,verification:'conditional_readback'});
  return {m,task};
}
test('matched conditional readback precedes durable verified transition',async()=>fixture(async f=>{
  const {m,task}=await run(f);const r=await task;
  assert.equal(r.state,'verified');assert.equal(r.requiresAttachmentTransaction,true);
  assert.deepEqual(m.calls,['reserve','sending','PUT','HEAD','HEAD','GET','HEAD','verified']);
}));
for (const [name,opts] of [
  ['remote content SHA mismatch',{corrupt:true}],
  ['object ETag replaced during verification',{changed:true}],
  ['remote partial ContentRange',{range:true}],
  ['conditional GET stream failure',{broken:true}],
  ['incorrect remote MIME',{wrongType:true}]
]) {
  test(`mismatched ${name} quarantines and never verifies or retries`,async()=>fixture(async f=>{
    const {m,task}=await run(f,opts);
    await assert.rejects(task,e=>e.code==='R2_UPLOAD_RECONCILIATION_REQUIRED');
    assert.equal(m.calls.filter(x=>x==='PUT').length,1);
    assert.equal(m.calls.includes('verified'),false);
    assert.equal(m.calls.at(-1),'reconcile');
  }));
}
test('content-readback policy refuses missing conditional GET before reservation',async()=>fixture(async f=>{
  const m=mock(f);delete m.r2.getObject;
  await assert.rejects(createAttestedJournaledUpload({r2:m.r2,journal:m.journal,
    attempt:m.attempt,verification:'conditional_readback'}),/Explicit journal/);
  assert.deepEqual(m.calls,[]);
}));
test('unknown verification policies are rejected before reservations and R2',async()=>fixture(async f=>{
  const m=mock(f);
  await assert.rejects(createAttestedJournaledUpload({r2:m.r2,journal:m.journal,
    attempt:m.attempt,verification:'disabled'}),/Unknown upload verification policy/);
  assert.deepEqual(m.calls,[]);
}));
test('image route requires explicit journal and never silently grants web API pool journal privilege',async()=>fixture(async f=>{
  const m=mock(f);
  await assert.rejects(route.reviewAttach({pool:{connect:async()=>{}},r2:m.r2,
    authenticatedAccountId:OWNER,authenticatedAccountType:'normal',authenticatedAuthVersion:3,authenticatedSessionId:'00000000-0000-4000-8000-000000000001',
    purpose:'post_image',mediaId:ID,filePath:f.file,objectKey:m.attempt.key,
    sizeBytes:f.bytes.length,width:320,height:240,coordinator:async()=>assert.fail('should not call')}),
    /Attested image dependencies missing/);
  assert.deepEqual(m.calls,[]);
  const source=fs.readFileSync(path.join(ROOT,'backend/services/r2AttestedImageRouteReview.js'),'utf8');
  assert.doesNotMatch(source,/makeJournal\(pool\)/);
  assert.match(source,/RELEASE_APPROVED_IN_SOURCE = false/);
}));
test('image attachment coordinator explicitly requires remote SHA readback',()=>{
  const s=fs.readFileSync(path.join(ROOT,'review_proposals/r2AttestedImageAttachment_REVIEW_ONLY.cjs'),'utf8');
  assert.match(s,/verification:'conditional_readback'/);
});
test('R2 conditional GET capability sends IfMatch and no Range or mutations',async()=>{
  const original=fs.readFileSync(path.join(ROOT,'backend/services/r2Storage.js'),'utf8');
  const events=[];
  class GetObjectCommand{constructor(input){this.input=input;}}
  class S3Client {async send(cmd){events.push(cmd);return {Body:null};}}
  const context={module:{exports:{}},__dirname:path.join(ROOT,'backend/services'),
    require(name){if(name==='./r2JournaledBufferFence')return require('../backend/services/r2JournaledBufferFence.js');
    if(name==='./r2LegacyWriterFence')return require('../backend/services/r2LegacyWriterFence.js');
      if(name==='node:fs')return {readFileSync(){return [
      'R2_ENDPOINT=https://r2example.r2.cloudflarestorage.com',
      'R2_ACCESS_KEY_ID=mock','R2_SECRET_ACCESS_KEY=mock',
      'R2_REELS_BUCKET=test-reels','R2_IMAGES_BUCKET=test-images'].join('\n');}};
      if(name==='node:path')return path;
      if(name==='@aws-sdk/client-s3')return {S3Client,GetObjectCommand,HeadObjectCommand:class{},PutObjectCommand:class{}};
      if(name==='@aws-sdk/s3-request-presigner')return {getSignedUrl:async()=>{throw Error('unexpected');}};
      throw Error('unexpected require');},URL,Buffer,Error};
  vm.runInNewContext(original,context,{filename:'r2Storage-review.js'});
  await assert.rejects(context.module.exports.getObject({kind:'images',key:`avatars/${ID}.webp`,ifMatch:'\nwrong'}),/Valid conditional ETag required/);
  assert.equal(events.length,0);
  await context.module.exports.getObject({kind:'images',key:`avatars/${ID}.webp`,ifMatch:'"etag"'});
  assert.equal(events.length,1);
  assert.equal(events[0] instanceof GetObjectCommand,true);
  assert.equal(events[0].input.IfMatch,'"etag"');
  assert.equal(events[0].input.Bucket,'test-images');
  assert.equal('Range' in events[0].input,false);
});
