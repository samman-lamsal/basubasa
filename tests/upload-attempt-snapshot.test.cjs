'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const crypto=require('node:crypto');
const bytes=Buffer.from('synthetic-upload');
function fixture(mode,mutateAt,failPut=false) {
  const events=[],module={exports:{}};
  const original={attemptId:'00000000-0000-4000-8000-000000000001',mediaId:'00000000-0000-4000-8000-000000000002',ownerAccountId:'00000000-0000-4000-8000-000000000003',kind:'images',key:'images/synthetic.webp',contentType:'image/webp',filePath:'synthetic-only',expectedBytes:bytes.length,expectedSha256:crypto.createHash('sha256').update(bytes).digest('hex')};
  const input={...original};
  function mutate(stage){if(stage===mutateAt) Object.assign(input,{attemptId:original.mediaId,mediaId:original.ownerAccountId,ownerAccountId:original.attemptId,kind:'reels',key:'reels/changed.mp4',contentType:'video/mp4',filePath:'changed',expectedBytes:1,expectedSha256:'0'.repeat(64)});}
  const source=fs.readFileSync(path.join(__dirname,'../review_proposals/r2CreateOnlyJournalUpload_REVIEW_ONLY.cjs'),'utf8');
  vm.runInNewContext(source,{module,exports:module.exports,Buffer,require(name){
    if(name==='node:crypto')return crypto;
    if(name==='node:fs')return {constants:fs.constants,promises:{async open(p){
      events.push('open');assert.equal(p,original.filePath);mutate('open');
      return {async stat(){return {isFile:()=>true,size:bytes.length};},async read(b,o,l,pos){const n=Math.min(l,Math.max(0,bytes.length-pos));bytes.copy(b,o,pos,pos+n);return {bytesRead:n};},async close(){events.push('close');}};
    }}};
    if(name==='../backend/services/boundedFileSnapshot')return require('../backend/services/boundedFileSnapshot');
    if(name==='../backend/services/r2JournaledBufferFence')return {strictBufferRefusalActive:()=>true,issueAfterPossiblyWritten(a){assert.equal(a.key,original.key);assert.equal(Object.isFrozen(a),true);return 'synthetic-capability';}};
    if(name==='./r2ConditionalReadbackAttestation_REVIEW_ONLY.cjs')return {async verifyR2ConditionalReadback({expected:e}){
      assert.equal(e.key,original.key);assert.equal(e.expectedSha256,original.expectedSha256);
      return {result:'CONTENT_MATCHED_AT_OBSERVATION',...e,sha256:e.expectedSha256,observedEtag:'synthetic-etag',versionPinned:false,deletionAuthorized:false,publicationAuthorized:false};
    }};
    throw Error('Unexpected dependency');
  }});
  const journal={async reserve(a){events.push('reserve');assert.equal(Object.isFrozen(a),true);assert.notEqual(a,input);assert.equal(a.ownerAccountId,original.ownerAccountId);mutate('reserve');},async markPossiblyWritten(id){events.push('sending');assert.equal(id,original.attemptId);mutate('sending');return {attempt_id:id,state:'possibly_written'};},async markVerified(id,etag,size){events.push('verified');assert.equal(id,original.attemptId);assert.equal(size,original.expectedBytes);},async markNeedsReconciliation(id){events.push('reconcile');assert.equal(id,original.attemptId);}};
  async function put(a){events.push('put');assert.equal(a.key,original.key);assert.equal(a.kind,original.kind);assert.equal(a.contentType,original.contentType);mutate('put');if(failPut)throw Error('synthetic lost acknowledgement');return {provider:'r2',key:original.key,sizeBytes:bytes.length};}
  const r2={uploadFile:put,uploadBuffer:put,async headObject(a){events.push('head');assert.equal(a.key,original.key);mutate('head');return {ContentLength:bytes.length,ETag:'synthetic-etag'};},getObject(){assert.fail('stubbed readback only');}};
  return {input,original,events,run:()=>mode==='attested' ? module.exports.createAttestedJournaledUpload({journal,r2,attempt:input,verification:'conditional_readback'}) : module.exports.createOnlyJournaledUpload({journal,r2,attempt:input})};
}
for(const mode of ['attested','legacy']) {
  for(const stage of ['reserve','sending','put','head',...(mode==='attested'?['open']:[])])
    test(`${mode}: original intent survives mutation at ${stage}`,async()=>{
      const f=fixture(mode,stage);const result=await f.run();
      assert.equal(result.attemptId,f.original.attemptId);assert.equal(result.mediaId,f.original.mediaId);
      assert.equal(f.events.filter(x=>x==='put').length,1);assert.ok(!f.events.includes('reconcile'));
    });
  test(`${mode}: ambiguous write reconciles original identity without retry`,async()=>{
    const f=fixture(mode,'put',true);await assert.rejects(f.run(),e=>e.code==='R2_UPLOAD_RECONCILIATION_REQUIRED');
    assert.equal(f.events.filter(x=>x==='put').length,1);assert.equal(f.events.at(-1),'reconcile');
  });
  test(`${mode}: accessor identity rejected without invoking getter or side effects`,async()=>{
    const f=fixture(mode);Object.defineProperty(f.input,'key',{get(){assert.fail('getter invoked');}});
    await assert.rejects(f.run(),/Invalid durable upload intent/);assert.deepEqual(f.events,[]);
  });
  test(`${mode}: inherited identity rejected`,async()=>{
    const f=fixture(mode);delete f.input.key;Object.setPrototypeOf(f.input,{key:f.original.key});
    await assert.rejects(f.run(),/Invalid durable upload intent/);assert.deepEqual(f.events,[]);
  });
  test(`${mode}: trailing newline UUID rejected`,async()=>{
    const f=fixture(mode);f.input.attemptId+='\n';await assert.rejects(f.run(),/Invalid durable upload intent/);assert.deepEqual(f.events,[]);
  });
}
