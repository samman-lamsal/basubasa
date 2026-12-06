'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const crypto=require('node:crypto');
const snapshot=require('../backend/services/boundedFileSnapshot');
function file(bytes,chunk=Infinity) {
  const calls=[];
  return {calls,async read(buffer,offset,length,position){
    calls.push({allocation:buffer.length,length,position});
    const n=Math.min(length,chunk,Math.max(0,bytes.length-position));
    bytes.copy(buffer,offset,position,position+n);return {bytesRead:n};
  }};
}
test('partial reads reconstruct exact bytes and probe EOF',async()=>{
  const bytes=Buffer.from('synthetic contents'),handle=file(bytes,3);
  assert.deepEqual(await snapshot(handle,bytes.length,100),bytes);
  assert.deepEqual(handle.calls.at(-1),{allocation:1,length:1,position:bytes.length});
});
test('real workspace-local file handle uses the same bounded read contract',async()=>{
  const dir=fs.mkdtempSync(path.join(__dirname,'snapshot-fixture-'));
  const name=path.join(dir,'synthetic.bin');let handle;
  try {
    const bytes=Buffer.alloc(70000,0x5a);fs.writeFileSync(name,bytes,{flag:'wx'});
    handle=await fs.promises.open(name,'r');
    assert.deepEqual(await snapshot(handle,bytes.length,80000),bytes);
  } finally {
    if(handle)await handle.close();
    if(fs.existsSync(name))fs.unlinkSync(name);
    fs.rmdirSync(dir);
  }
});
test('large input uses bounded chunks and explicit positions',async()=>{
  const bytes=Buffer.alloc(150000,9),handle=file(bytes);
  assert.deepEqual(await snapshot(handle,bytes.length,200000),bytes);
  assert.deepEqual(handle.calls.map(c=>c.position),[0,65536,131072,150000]);
  assert.ok(handle.calls.every(c=>c.length<=65536));
});
test('growth is detected with only one byte beyond admitted size',async()=>{
  const handle=file(Buffer.alloc(1000));
  await assert.rejects(snapshot(handle,100,200),/exceeds admitted/);
  assert.deepEqual(handle.calls.map(c=>c.allocation),[100,1]);
});
test('truncated file fails rather than returning zero padding',async()=>{
  await assert.rejects(snapshot(file(Buffer.alloc(5)),6,100),/truncated/);
});
for(const n of [undefined,NaN,-1,0,0.5,11]) test(`invalid read count ${n} refused`,async()=>{
  await assert.rejects(snapshot({async read(){return {bytesRead:n};}},10,10),/invalid read/);
});
test('I/O failure retains its original error identity',async()=>{
  const err=Object.assign(Error('synthetic I/O failure'),{code:'EIO'});
  await assert.rejects(snapshot({async read(){throw err;}},1,1),e=>e===err);
});
test('invalid sizes refuse before any handle operation',async()=>{
  const handle={read(){assert.fail('read');}};
  for(const [size,max] of [[0,10],[-1,10],[1.5,10],[11,10],[1,100000001],[NaN,10]])
    await assert.rejects(snapshot(handle,size,max),TypeError);
});

function uploader(bytes,expectedBytes,failRead=false) {
  const events=[],handle=file(bytes,3);
  handle.stat=async()=>({isFile:()=>true,size:expectedBytes});
  handle.close=async()=>events.push('close');
  if(failRead)handle.read=async()=>{throw Error('synthetic read failure');};
  const module={exports:{}};
  const source=fs.readFileSync(path.join(__dirname,'../review_proposals/r2CreateOnlyJournalUpload_REVIEW_ONLY.cjs'),'utf8');
  vm.runInNewContext(source,{module,exports:module.exports,Buffer,require(name){
    if(name==='node:crypto')return crypto;
    if(name==='node:fs')return {constants:fs.constants,promises:{async open(){events.push('open');return handle;}}};
    if(name==='../backend/services/boundedFileSnapshot')return snapshot;
    if(name==='./r2ConditionalReadbackAttestation_REVIEW_ONLY.cjs')return {verifyR2ConditionalReadback(){assert.fail('unexpected policy');}};
    if(name==='../backend/services/r2JournaledBufferFence')return {strictBufferRefusalActive:()=>false,issueAfterPossiblyWritten(){assert.fail('unused capability');}};
    throw Error('Unexpected dependency');
  }});
  const attempt={attemptId:'00000000-0000-4000-8000-000000000001',mediaId:'00000000-0000-4000-8000-000000000002',ownerAccountId:'00000000-0000-4000-8000-000000000003',kind:'images',key:'images/test.webp',filePath:'synthetic',contentType:'image/webp',expectedBytes,expectedSha256:crypto.createHash('sha256').update(bytes).digest('hex')};
  const journal=Object.fromEntries(['reserve','markPossiblyWritten','markVerified','markNeedsReconciliation'].map(name=>[name,async()=>events.push(name)]));
  const r2={async uploadBuffer(input){events.push('put');assert.deepEqual(input.buffer,bytes);return {provider:'r2',key:attempt.key};},async headObject(){return {ContentLength:expectedBytes,ETag:'synthetic-etag'};}};
  return {events,run:()=>module.exports.createAttestedJournaledUpload({journal,r2,attempt})};
}
for(const [label,bytes,count,fail] of [['growth',Buffer.alloc(11),10,false],['truncation',Buffer.alloc(9),10,false],['read error',Buffer.alloc(10),10,true]])
test(`${label}: actual upload helper closes handle before any journal/storage effect`,async()=>{
  const f=uploader(bytes,count,fail);await assert.rejects(f.run());assert.deepEqual(f.events,['open','close']);
});
test('actual upload helper hashes bounded bytes and closes before reservation',async()=>{
  const f=uploader(Buffer.from('synthetic'),9);const result=await f.run();
  assert.equal(result.state,'verified');assert.deepEqual(f.events,['open','close','reserve','markPossiblyWritten','put','markVerified']);
});
