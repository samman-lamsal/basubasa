'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const fss=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const crypto=require('node:crypto');
const {createAttestedJournaledUpload}=require('../review_proposals/r2CreateOnlyJournalUpload_REVIEW_ONLY.cjs');
const ROOT=path.join(__dirname,'..');
const sql=fss.readFileSync(path.join(ROOT,'review_proposals/20261017_r2_journal_media_key_link_REVIEW_ONLY.sql'),'utf8');
const MEDIA='8f96d955-cc3e-4d86-b877-531bd279e09f';
const ID='2aae8f43-83e3-4d81-9fcd-3b15ac7259c8';
const OWNER='fa3b790d-cc3d-4fd7-8fb8-f6d2ec2265e6';
function makeAttempt(filePath,bytes,extra={}) {return {attemptId:ID,mediaId:MEDIA,ownerAccountId:OWNER,
  kind:'images',key:`avatars/${MEDIA}.webp`,filePath,contentType:'image/webp',expectedBytes:bytes.length,
  expectedSha256:crypto.createHash('sha256').update(bytes).digest('hex'),...extra};}
async function fixture(run) {const dir=await fs.mkdtemp(path.join(os.tmpdir(),'basubasa-attested-')); const file=path.join(dir,'input.webp');const bytes=Buffer.from('Basubasa immutable source payload 20261017');await fs.writeFile(file,bytes,{mode:0o600});try{return await run({file,bytes,dir});}finally{await fs.rm(dir,{recursive:true,force:true});}}
function mocks(extra={}) {const calls=[];let state='none';const journal={async reserve(){calls.push('reserve');if(extra.reserveErr)throw Error('reserve failed');state='reserved';},
  async markPossiblyWritten(){calls.push('sending');if(extra.sendingErr)throw Error('possibly-written commit failed');state='possibly_written';if(extra.onSending)await extra.onSending();},
  async markVerified(){calls.push('verified');if(extra.verifyErr)throw Error('verify lost ack');state='verified';},
  async markNeedsReconciliation(){calls.push('reconcile');if(extra.reconcileErr)throw Error('DB unreachable');state='reconcile_required';}};
  const r2={async uploadBuffer(a){calls.push('PUT');if(extra.putErr)throw extra.putErr;assert.ok(Buffer.isBuffer(a.buffer)); if(extra.expectedBytes)assert.deepEqual(a.buffer,extra.expectedBytes);return {provider:'r2',key:a.key};},
    async headObject(){calls.push('HEAD');if(extra.headErr)throw Error('HEAD timeout');return {ContentLength:extra.headWrong?13:extra.size,ETag:'"etag"'};},
    async uploadFile(){assert.fail('must not stream the potentially mutable original path');}};
  return {calls,journal,r2,getState:()=>state};}
test('attested upload reserves after hashing and commits possibly_written before create-only PUT',async()=>fixture(async ({file,bytes})=>{
  const m=mocks({size:bytes.length,expectedBytes:bytes});const result=await createAttestedJournaledUpload({journal:m.journal,r2:m.r2,attempt:makeAttempt(file,bytes)});
  assert.equal(result.state,'verified');assert.equal(result.requiresAttachmentTransaction,true);
  assert.deepEqual(m.calls,['reserve','sending','PUT','HEAD','verified']);
}));
test('source mutated after snapshot cannot alter uploaded bytes',async()=>fixture(async ({file,bytes})=>{
  const m=mocks({size:bytes.length,expectedBytes:bytes,onSending:()=>fs.writeFile(file,Buffer.alloc(bytes.length,0x78))});
  await createAttestedJournaledUpload({journal:m.journal,r2:m.r2,attempt:makeAttempt(file,bytes)});
  assert.equal((await fs.readFile(file)).equals(bytes),false);
}));
test('wrong declared hash fails before journal or remote call',async()=>fixture(async ({file,bytes})=>{
  const m=mocks();await assert.rejects(createAttestedJournaledUpload({journal:m.journal,r2:m.r2,attempt:makeAttempt(file,bytes,{expectedSha256:'f'.repeat(64)})}),/SHA-256\/size mismatch/);assert.deepEqual(m.calls,[]);
}));
test('wrong declared byte size fails before journal or remote call',async()=>fixture(async ({file,bytes})=>{
  const m=mocks();await assert.rejects(createAttestedJournaledUpload({journal:m.journal,r2:m.r2,attempt:makeAttempt(file,bytes,{expectedBytes:bytes.length+1})}),/size or file type mismatch/);assert.deepEqual(m.calls,[]);
}));
test('symlink source is rejected without reservation',async()=>fixture(async ({file,bytes,dir})=>{
  const link=path.join(dir,'symlink.webp');await fs.symlink(file,link);const m=mocks();await assert.rejects(createAttestedJournaledUpload({journal:m.journal,r2:m.r2,attempt:makeAttempt(link,bytes)}));assert.deepEqual(m.calls,[]);
}));
test('directory source cannot reach journal or storage',async()=>fixture(async ({bytes,dir})=>{
  const m=mocks();await assert.rejects(createAttestedJournaledUpload({journal:m.journal,r2:m.r2,attempt:makeAttempt(dir,bytes)}),/size or file type mismatch/);assert.deepEqual(m.calls,[]);
}));
test('image memory limit is bounded before any source or database access',async()=>{
  const m=mocks();const a=makeAttempt('/this/path/does/not/exist',Buffer.from('ok'),{expectedBytes:20_000_001});await assert.rejects(createAttestedJournaledUpload({journal:m.journal,r2:m.r2,attempt:a}),/memory limit/);assert.deepEqual(m.calls,[]);
});
test('failed durable reservation prevents upload',async()=>fixture(async ({file,bytes})=>{
  const m=mocks({reserveErr:true,size:bytes.length});await assert.rejects(createAttestedJournaledUpload({journal:m.journal,r2:m.r2,attempt:makeAttempt(file,bytes)}),/reserve failed/);assert.deepEqual(m.calls,['reserve']);
}));
test('uncertain possibly-written commit prevents upload',async()=>fixture(async ({file,bytes})=>{
  const m=mocks({sendingErr:true,size:bytes.length});await assert.rejects(createAttestedJournaledUpload({journal:m.journal,r2:m.r2,attempt:makeAttempt(file,bytes)}),/possibly-written/);assert.deepEqual(m.calls,['reserve','sending']);
}));
test('failed conditional PUT retains journal for reconciliation',async()=>fixture(async ({file,bytes})=>{
  const m=mocks({size:bytes.length,putErr:Object.assign(Error('precondition failed'),{$metadata:{httpStatusCode:412}})});await assert.rejects(createAttestedJournaledUpload({journal:m.journal,r2:m.r2,attempt:makeAttempt(file,bytes)}),e=>e.code==='R2_UPLOAD_RECONCILIATION_REQUIRED');assert.equal(m.getState(),'reconcile_required');assert.deepEqual(m.calls,['reserve','sending','PUT','reconcile']);
}));
test('wrong remote HEAD observation quarantines attempt',async()=>fixture(async ({file,bytes})=>{
  const m=mocks({size:bytes.length,headWrong:true});await assert.rejects(createAttestedJournaledUpload({journal:m.journal,r2:m.r2,attempt:makeAttempt(file,bytes)}),e=>e.code==='R2_UPLOAD_RECONCILIATION_REQUIRED');assert.equal(m.getState(),'reconcile_required');assert.deepEqual(m.calls,['reserve','sending','PUT','HEAD','reconcile']);
}));
test('failed DB verification and failed reconciliation still never retry PUT',async()=>fixture(async ({file,bytes})=>{
  const m=mocks({size:bytes.length,verifyErr:true,reconcileErr:true});await assert.rejects(createAttestedJournaledUpload({journal:m.journal,r2:m.r2,attempt:makeAttempt(file,bytes)}),e=>e.code==='R2_UPLOAD_RECONCILIATION_REQUIRED');assert.deepEqual(m.calls,['reserve','sending','PUT','HEAD','verified','reconcile']);assert.equal(m.getState(),'possibly_written');
}));
test('new SQL mapping admits avatars in images bucket and retains stricter unknown-key refusal',()=>{
  assert.match(sql,/WHEN p_key LIKE 'posts\/images\/%' THEN 'images'/);
  assert.match(sql,/WHEN p_key ~ '\^avatars\//);
  assert.match(sql,/WHEN p_key LIKE 'reels\/%' THEN 'reels'/);
  assert.match(sql,/ELSE NULL END/);
  assert.match(sql,/R2 media key has no approved bucket mapping/);
});
test('review-only writer remains inactive and low-level R2 PUT is create-only',()=>{
  const service=fss.readFileSync(path.join(ROOT,'backend/services/r2Storage.js'),'utf8');
  const review=fss.readFileSync(path.join(ROOT,'review_proposals/r2CreateOnlyJournalUpload_REVIEW_ONLY.cjs'),'utf8');
  assert.match(service,/IfNoneMatch: "\*"/);
  assert.match(review,/fs\.constants\.O_NOFOLLOW/);
  assert.match(review,/uploadBuffer\(/);
  assert.doesNotMatch(review,/deleteObject|DeleteObjectCommand/);
  for(const file of ['backend/routes/media.js','backend/routes/reels.js','backend/routes/storyVideoUploads.js','backend/services/r2Mirror.js']) {
    assert.doesNotMatch(fss.readFileSync(path.join(ROOT,file),'utf8'),/createAttestedJournaledUpload|r2CreateOnlyJournalUpload_REVIEW_ONLY/);
  }
});
