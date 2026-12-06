'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const fence=require('../backend/services/r2JournaledBufferFence');
const {createAttestedJournaledUpload}=require('../review_proposals/r2CreateOnlyJournalUpload_REVIEW_ONLY.cjs');
const ENV='BASUBASA_REFUSE_UNJOURNALED_R2_BUFFER_WRITES';
const ID='318d1d9c-a3b0-4bc2-80a6-639e5c902482';
const OWNER='11111111-1111-4111-8111-111111111111';
const CONTENT=Buffer.from('private test-only content');
const attempt=Object.freeze({attemptId:'22222222-2222-4222-8222-222222222222',mediaId:ID,
 ownerAccountId:OWNER,kind:'images',key:`avatars/${ID}.webp`,contentType:'image/webp',
 expectedBytes:CONTENT.length,expectedSha256:crypto.createHash('sha256').update(CONTENT).digest('hex')});
const proof={attempt_id:attempt.attemptId,state:'possibly_written'};
async function inMode(value, fn){const old=process.env[ENV];if(value===undefined)delete process.env[ENV];else process.env[ENV]=value;try{return await fn();}finally{if(old===undefined)delete process.env[ENV];else process.env[ENV]=old;}}
function intent(){return {kind:attempt.kind,key:attempt.key,buffer:Buffer.from(CONTENT),contentType:attempt.contentType};}
function refusal(fn){assert.throws(fn,e=>e.code==='R2_BUFFER_JOURNAL_CAPABILITY_REQUIRED');}
test('strict denial is off by default and only 1 turns it on', async()=>{await inMode(undefined,()=>assert.equal(fence.strictBufferRefusalActive(),false));await inMode('true',()=>assert.equal(fence.strictBufferRefusalActive(),false));await inMode('1',()=>assert.equal(fence.strictBufferRefusalActive(),true));});
test('missing or forged capability cannot reach strict R2 write',()=>inMode('1',()=>{
  refusal(()=>fence.consumeForBufferWrite(intent()));
  refusal(()=>fence.consumeForBufferWrite({...intent(),capability:Object.freeze({})}));
}));
test('invalid possibly-written SQL proof or cross-attempt proof cannot mint capability',()=>inMode('1',()=>{
  for(const bad of [undefined,{}, {attempt_id:attempt.attemptId,state:'reserved'},
    {attempt_id:OWNER,state:'possibly_written'},
    {attempt_id:attempt.attemptId,state:'verified'}]) refusal(()=>fence.issueAfterPossiblyWritten(attempt,bad));
}));
test('one-use token is tied to exact source hash, size, bucket, key and MIME',()=>inMode('1',()=>{
  for(const change of [ {key:`avatars/${OWNER}.webp`}, {kind:'reels'}, {contentType:'image/png'},
     {buffer:Buffer.alloc(CONTENT.length,42)}, {buffer:Buffer.concat([CONTENT,Buffer.from('!')])}]) {
    const cap=fence.issueAfterPossiblyWritten(attempt,proof);
    refusal(()=>fence.consumeForBufferWrite({...intent(), ...change,capability:cap}));
    refusal(()=>fence.consumeForBufferWrite({...intent(),capability:cap}));
  }
}));
test('valid token can be consumed once and cannot authorize a replay',()=>inMode('1',()=>{
 const cap=fence.issueAfterPossiblyWritten(attempt,proof);
 assert.doesNotThrow(()=>fence.consumeForBufferWrite({...intent(),capability:cap}));
 refusal(()=>fence.consumeForBufferWrite({...intent(),capability:cap}));
}));
test('strict denial is checked before low-level SDK/config access',()=>inMode('1',async()=>{
 // The raw R2 transport must invoke the common fence before credential parsing.
 const src=fs.readFileSync(path.join(__dirname,'../backend/services/r2Storage.js'),'utf8');
 const pos=src.indexOf('async function uploadBuffer(');
 assert.ok(src.indexOf('consumeForBufferWrite(',pos)<src.indexOf('validateKey(key);',pos));
 assert.ok(src.indexOf('consumeForBufferWrite(',pos)<src.indexOf('getClient().send(',pos));
 assert.match(src.slice(pos),/IfNoneMatch: "\*"/);
}));
test('strict approved journal transition enables one verified create-only PUT',()=>inMode('1',async()=>{
 const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'basubasa-buffer-cap-'));
 try{
  const filename=path.join(tmp,'media.webp');fs.writeFileSync(filename,CONTENT);
  const steps=[];
  const journal={
    async reserve(a){steps.push('reserve');assert.equal(a.attemptId,attempt.attemptId);return {state:'reserved'};},
    async markPossiblyWritten(id){steps.push('possibly_written');assert.equal(id,attempt.attemptId);return proof;},
    async markVerified(id,etag,bytes){steps.push('verified');assert.equal(id,attempt.attemptId);assert.equal(bytes,CONTENT.length);},
    async markNeedsReconciliation(){steps.push('reconciliation');}
  };
  const r2={
    async uploadBuffer(args){steps.push('PUT');fence.consumeForBufferWrite(args);assert.deepEqual(args.buffer,CONTENT);return {provider:'r2',key:attempt.key};},
    async headObject(){steps.push('HEAD');return {ETag:'"abc"',ContentLength:CONTENT.length,ContentType:'image/webp'};},
    async getObject({ifMatch}){steps.push('GET');assert.equal(ifMatch,'"abc"');return {Body:(async function*(){yield CONTENT;})(),ContentLength:CONTENT.length,ContentType:'image/webp',ETag:'"abc"'};}
  };
  const result=await createAttestedJournaledUpload({journal,r2,attempt:{...attempt,filePath:filename},verification:'conditional_readback'});
  assert.equal(result.state,'verified');
  assert.deepEqual(steps,['reserve','possibly_written','PUT','HEAD','HEAD','GET','HEAD','verified']);
 }finally{fs.rmSync(tmp,{recursive:true,force:true});}
}));
test('strict journal adapter refuses invalid database proof without remote PUT',()=>inMode('1',async()=>{
 const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'basubasa-buffer-bad-proof-'));
 try{
  const filename=path.join(tmp,'media.webp');fs.writeFileSync(filename,CONTENT);
  const steps=[];
  const journal={async reserve(){steps.push('reserve');},async markPossiblyWritten(){steps.push('possibly_written');return {state:'possibly_written',attempt_id:OWNER};},
    async markVerified(){steps.push('verified');},async markNeedsReconciliation(){steps.push('reconciliation');}};
  const r2={async uploadBuffer(){steps.push('PUT');},async headObject(){steps.push('HEAD');},async getObject(){steps.push('GET');}};
  await assert.rejects(createAttestedJournaledUpload({journal,r2,attempt:{...attempt,filePath:filename},verification:'conditional_readback'}),e=>e.code==='R2_BUFFER_JOURNAL_CAPABILITY_REQUIRED');
  assert.deepEqual(steps,['reserve','possibly_written']);
 }finally{fs.rmSync(tmp,{recursive:true,force:true});}
}));
test('strict buffer refusal cannot enable Reel, Story or image routes or publish media',()=>{
 for(const file of ['r2AttestedReelRouteReview.js','r2AttestedStoryVideoRouteReview.js','r2AttestedImageRouteReview.js']){
   assert.match(fs.readFileSync(path.join(__dirname,'../backend/services',file),'utf8'),/RELEASE_APPROVED_IN_SOURCE = false/);
 }
 assert.doesNotMatch(fs.readFileSync(path.join(__dirname,'../backend/services/r2JournaledBufferFence.js'),'utf8'),/DeleteObjectCommand|PutObjectCommand|createSignedReadUrl/);
});
function lowLevelSdkProbe(){
 const vm=require('node:vm');
 const source=fs.readFileSync(path.join(__dirname,'../backend/services/r2Storage.js'),'utf8');
 const calls=[];
 class S3Client{async send(command){calls.push(['remote-put',command.input]);return {ETag:'"mock"'};}}
 class PutObjectCommand{constructor(input){this.input=input;}}
 class HeadObjectCommand{};class GetObjectCommand{};
 const mockFs={readFileSync(){calls.push('credentials-read');return [
   'R2_ENDPOINT=https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com',
   'R2_ACCESS_KEY_ID=fixture','R2_SECRET_ACCESS_KEY=fixture',
   'R2_IMAGES_BUCKET=basubasa-backend-test','R2_REELS_BUCKET=basubasa-backend-test'
 ].join('\n')}};
 const exports={};const module={exports};
 vm.runInNewContext(source,{module,__dirname:path.join(__dirname,'../backend/services'),
   require(name){if(name==='node:fs')return mockFs;if(name==='node:path')return path;
     if(name==='./r2LegacyWriterFence')return require('../backend/services/r2LegacyWriterFence');
     if(name==='./r2JournaledBufferFence')return fence;
     if(name==='@aws-sdk/client-s3')return {S3Client,PutObjectCommand,HeadObjectCommand,GetObjectCommand};
     if(name==='@aws-sdk/s3-request-presigner')return {getSignedUrl:async()=>''};
     throw Error('unexpected import '+name);
   },Buffer,URL,Error},{filename:'r2Storage.js'});
 return {storage:module.exports,calls};
}
test('strict R2 SDK transport rejects raw/forged buffer before credentials or network',()=>inMode('1',async()=>{
 const {storage,calls}=lowLevelSdkProbe();
 await assert.rejects(storage.uploadBuffer(intent()),{code:'R2_BUFFER_JOURNAL_CAPABILITY_REQUIRED'});
 await assert.rejects(storage.uploadBuffer({...intent(),capability:Object.freeze({})}),{code:'R2_BUFFER_JOURNAL_CAPABILITY_REQUIRED'});
 assert.deepEqual(calls,[]);
}));
test('strict R2 SDK transport accepts exactly one receipt-bound conditional PUT',()=>inMode('1',async()=>{
 const {storage,calls}=lowLevelSdkProbe();
 const cap=fence.issueAfterPossiblyWritten(attempt,proof);
 await storage.uploadBuffer({...intent(),capability:cap});
 assert.equal(calls.filter(x=>Array.isArray(x) && x[0]==='remote-put').length,1);
 const put=calls.find(x=>Array.isArray(x)&&x[0]==='remote-put')[1];
 assert.equal(put.IfNoneMatch,'*');assert.equal(put.Bucket,'basubasa-backend-test');
 assert.deepEqual(put.Body,CONTENT);
 await assert.rejects(storage.uploadBuffer({...intent(),capability:cap}),{code:'R2_BUFFER_JOURNAL_CAPABILITY_REQUIRED'});
 assert.equal(calls.filter(x=>Array.isArray(x)&&x[0]==='remote-put').length,1);
}));
