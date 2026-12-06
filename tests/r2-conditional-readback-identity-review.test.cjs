'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {Readable} = require('node:stream');
const {verifyR2ConditionalReadback: verify, makeR2ReadbackAdapter} = require('../review_proposals/r2ConditionalReadbackAttestation_REVIEW_ONLY.cjs');
const DATA = Buffer.from('Basubasa remote readback test fixture -- no real R2 contact');
const expected = Object.freeze({kind:'images',key:'posts/images/sample.webp',expectedBytes:DATA.length,
  expectedSha256:crypto.createHash('sha256').update(DATA).digest('hex'),contentType:'image/webp'});
function mock({pre, get, post, stream, getError, headError}={}) {
  const calls=[];let heads=0;
  const base={ContentLength:DATA.length,ETag:'"etag-for-observation"',ContentType:'image/webp'};
  return {calls,r2:{async headObject(args){calls.push(['HEAD',args]);if(headError)throw Error('HEAD failed');return {...base,...(heads++ ? post:pre)};},
    async getObject(args){calls.push(['GET',args]);if(getError)throw Error('412 PreconditionFailed');return {...base,Body:stream??Readable.from([DATA]),...get};}}};
}
async function rejected(x,e=expected){await assert.rejects(verify({r2:x.r2,expected:e}),v=>v.code==='R2_CONTENT_IDENTITY_UNVERIFIED');}
test('bounded readback requires HEAD then If-Match GET then second HEAD, with no writes',async()=>{
  const x=mock();const result=await verify({r2:x.r2,expected});assert.deepEqual(x.calls.map(c=>c[0]),['HEAD','GET','HEAD']);
  assert.equal(x.calls[1][1].ifMatch,'"etag-for-observation"');assert.equal(result.sha256,expected.expectedSha256);
  assert.equal(result.deletionAuthorized,false);assert.equal(result.publicationAuthorized,false);assert.equal(result.versionPinned,false);
  assert.equal(result.result,'CONTENT_MATCHED_AT_OBSERVATION');
});
test('mismatched initial HEAD size fails before GET',async()=>{const x=mock({pre:{ContentLength:999}});await rejected(x);assert.deepEqual(x.calls.map(c=>c[0]),['HEAD']);});
test('mismatched initial content-type fails before GET',async()=>{const x=mock({pre:{ContentType:'video/mp4'}});await rejected(x);assert.deepEqual(x.calls.map(c=>c[0]),['HEAD']);});
test('GET precondition failure is unverified and no retries occur',async()=>{const x=mock({getError:true});await rejected(x);assert.deepEqual(x.calls.map(c=>c[0]),['HEAD','GET']);});
test('GET different ETag cannot be read as same object',async()=>{const x=mock({get:{ETag:'"wrong"'}});await rejected(x);assert.deepEqual(x.calls.map(c=>c[0]),['HEAD','GET']);});
test('ranged/partial GET is refused even if claimed length matches',async()=>{const x=mock({get:{ContentRange:'bytes 0-50/51'}});await rejected(x);assert.deepEqual(x.calls.map(c=>c[0]),['HEAD','GET']);});
test('full-length forged response with wrong content bytes fails SHA-256',async()=>{const x=mock({stream:Readable.from([Buffer.alloc(DATA.length,0x41)])});await rejected(x);assert.deepEqual(x.calls.map(c=>c[0]),['HEAD','GET']);});
test('chunk stream exceeding expected size aborts without another HEAD',async()=>{const x=mock({stream:Readable.from([DATA,Buffer.from('extra')])});await rejected(x);assert.deepEqual(x.calls.map(c=>c[0]),['HEAD','GET']);});
test('short response stream cannot pass merely because GET headers claim full size',async()=>{const x=mock({stream:Readable.from([DATA.subarray(0,10)])});await rejected(x);});
test('nonbinary GET chunk fails closed',async()=>{const x=mock({stream:Readable.from(['not-binary'],{objectMode:true})});await rejected(x);});
test('GET stream error fails closed with no POST check or retry',async()=>{
  async function* gen(){yield DATA.subarray(0,5);throw Error('socket broken');}
  const x=mock({stream:Readable.from(gen())});await rejected(x);assert.deepEqual(x.calls.map(c=>c[0]),['HEAD','GET']);
});
test('changed ETag after readback is rejected',async()=>{const x=mock({post:{ETag:'"replaced"'}});await rejected(x);assert.deepEqual(x.calls.map(c=>c[0]),['HEAD','GET','HEAD']);});
test('changed size after readback is rejected',async()=>{const x=mock({post:{ContentLength:DATA.length+1}});await rejected(x);});
test('missing ETag and unknown metadata fail closed',async()=>{for(const pre of [{ETag:undefined},{ETag:'\nspoof'},{ContentLength:undefined}]){const x=mock({pre});await rejected(x);}});
test('invalid sizes, SHA, keys, kind and adapters are denied before R2',async()=>{
  for(const e of [{key:'../escape'},{key:'//bad'},{kind:'other'},{expectedBytes:50_000_001},{expectedSha256:'x'.repeat(64)}]){
    const x=mock();await rejected(x,{...expected,...e});assert.deepEqual(x.calls,[]);
  }
  await assert.rejects(verify({r2:{},expected}),v=>v.code==='R2_CONTENT_IDENTITY_UNVERIFIED');
});
test('read-only adapter sends HeadObject and conditional GetObject, and exposes no delete or put',async()=>{
  class HeadObjectCommand {constructor(input){this.input=input;}}
  class GetObjectCommand {constructor(input){this.input=input;}}
  const calls=[];const client={send:async c=>{calls.push(c);return c.input;}};
  const adapter=makeR2ReadbackAdapter({client,buckets:{images:'basubasa-images',reels:'basubasa-reels'},commands:{HeadObjectCommand,GetObjectCommand}});
  await adapter.headObject({kind:'images',key:expected.key});await adapter.getObject({kind:'images',key:expected.key,ifMatch:'"etag"'});
  assert.deepEqual(calls.map(c=>c.input),[{Bucket:'basubasa-images',Key:expected.key},{Bucket:'basubasa-images',Key:expected.key,IfMatch:'"etag"'}]);
  assert.equal(adapter.deleteObject,undefined);assert.equal(adapter.putObject,undefined);
  assert.throws(()=>adapter.getObject({kind:'images',key:expected.key,ifMatch:''}),e=>e.code==='R2_CONTENT_IDENTITY_UNVERIFIED');
});
test('readback source is unmounted, has no deletion or publication capability',()=>{
  const root=path.join(__dirname,'..');const readback=fs.readFileSync(path.join(root,'review_proposals/r2ConditionalReadbackAttestation_REVIEW_ONLY.cjs'),'utf8');
  assert.doesNotMatch(readback,/DeleteObjectCommand|PutObjectCommand|\.deleteObject\(|\.uploadFile\(/);
  for(const p of ['backend/routes/media.js','backend/routes/reels.js','backend/routes/storyVideoUploads.js','backend/services/r2Storage.js']) {
    assert.doesNotMatch(fs.readFileSync(path.join(root,p),'utf8'),/r2ConditionalReadbackAttestation_REVIEW_ONLY/);
  }
});
