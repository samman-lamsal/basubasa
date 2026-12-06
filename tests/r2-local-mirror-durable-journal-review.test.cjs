'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const vm=require('node:vm');
const ROOT=path.resolve(__dirname,'..');
const {createAttestedLocalMirror,bucketForKey}=require('../review_proposals/r2AttestedLocalMirror_REVIEW_ONLY.cjs');
const {makeMirrorJournal}=require('../review_proposals/r2LocalMirrorJournalDb_REVIEW_ONLY.cjs');
const ID='1f6dedab-4ed5-4fd6-912c-123456789abc';
const OWNER='a3f12bcd-5b67-4c61-856a-123456789abc';
const ATT='ede2c3a1-7a73-41ad-9e5a-987654321abc';
function setup(callback) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'basubasa-mirror-offline-'));
  const file=path.join(dir,'mirror.webp');
  const data=Buffer.from('synthetic-private-local-image-'.repeat(3));
  fs.writeFileSync(file,data,{mode:0o600});
  const attempt={attemptId:ATT,mediaId:ID,ownerAccountId:OWNER,kind:'images',
    key:`avatars/${ID}.webp`,contentType:'image/webp',filePath:file,
    expectedBytes:data.length,expectedSha256:crypto.createHash('sha256').update(data).digest('hex')};
  return Promise.resolve().then(()=>callback({file,dir,data,attempt})).finally(()=>fs.rmSync(dir,{recursive:true,force:true}));
}
function mocks(opts={}) {
  const calls=[];
  let state='unclaimed';
  const journal={
    async reserve(){calls.push('reserve');if(opts.reserveFail)throw Error('key already claimed');state='reserved';},
    async markPossiblyWritten(){calls.push('possibly');if(opts.beforePutFail)throw Error('journal unavailable');state='possibly_written';},
    async markObserved(_id,etag,size){calls.push('observed');if(opts.observeFail)throw Error('observation DB unavailable');assert.equal(etag,'"test-etag"');assert.ok(size>0);state='observed';},
    async markNeedsReconciliation(){calls.push('reconcile');if(opts.reconcileFail)throw Error('DB unavailable');state='reconcile_required';}
  };
  const r2={
    async uploadBuffer({kind,key,buffer,contentType}) {calls.push('PUT');assert.equal(kind,'images');assert.equal(contentType,'image/webp');assert.equal(key,`avatars/${ID}.webp`);assert.ok(Buffer.isBuffer(buffer));if(opts.putFail)throw Error('lost ack');return {provider:'r2',key};},
    async headObject(){calls.push('HEAD');if(opts.headFail)throw Error('HEAD unreachable');return {ContentLength:opts.headSize ?? 90,ETag:'"test-etag"'};}
  };
  return {calls,journal,r2,getState:()=>state};
}
function r2MirrorWithFakeTransport() {
  const code=fs.readFileSync(path.join(ROOT,'backend/services/r2Mirror.js'),'utf8');
  let remote=0;
  const context={module:{exports:{}},exports:{},process:{env:{BASUBASA_R2_MIRROR:'1'}},
    console:{log(){},error(){}},require(name){if(name==='./safeErrorLog')return {logError(){}};assert.equal(name,'./r2Storage');return {
      async uploadFile(){remote++;throw Error('must not run');},async headObject(){remote++;throw Error('must not run');}
    };}};
  vm.runInNewContext(code,context);
  return {mirror:context.module.exports,remote:()=>remote,code};
}

test('mirror upload remains source-disabled even when legacy environment flag is enabled',async()=>{
  const {mirror,remote,code}=r2MirrorWithFakeTransport();
  assert.match(code,/MIRROR_JOURNAL_RELEASE_APPROVED_IN_SOURCE\s*=\s*false/);
  assert.equal(await mirror({kind:'images',key:'x',filePath:'fake',contentType:'image/webp'}),false);
  assert.equal(remote(),0);
});
test('normal mirror-disabled behavior returns false without network',async()=>{
  const {mirror,remote}=r2MirrorWithFakeTransport();
  assert.equal(await mirror({kind:'reels'}),false);assert.equal(remote(),0);
});
test('mirror key mapper knows avatars, post images and Reel videos/thumbnails',()=>{
  assert.equal(bucketForKey(`avatars/${ID}.webp`),'images');
  assert.equal(bucketForKey(`reels/videos/${ID}.mp4`),'reels');
  assert.equal(bucketForKey(`reels/thumbnails/${ID}.webp`),'reels');
  assert.equal(bucketForKey(`posts/images/${ID}.webp`),'images');
  assert.equal(bucketForKey('../cross-namespace'),'null'==='null'?null:undefined);
});
test('verified source bytes reserve before possible PUT, and record private observation',()=>setup(async({attempt})=>{
  const m=mocks({headSize:attempt.expectedBytes});
  const result=await createAttestedLocalMirror({attempt,journal:m.journal,r2:m.r2});
  assert.deepEqual(m.calls,['reserve','possibly','PUT','HEAD','observed']);
  assert.equal(result.state,'observed');assert.equal(result.publiclyPublished,false);
  assert.equal(result.storageProviderUnchanged,true);assert.equal(result.physicalDeletionAuthorized,false);
  assert.equal(m.getState(),'observed');
}));
test('forged account or ID is refused without reserving or contacting storage',()=>setup(async({attempt})=>{
  for(const bad of [{ownerAccountId:'not-uuid'},{mediaId:'not-uuid'},{attemptId:'not-uuid'}]){
    const m=mocks();await assert.rejects(createAttestedLocalMirror({attempt:{...attempt,...bad},journal:m.journal,r2:m.r2}),e=>e.code==='R2_MIRROR_REVIEW_INVALID');assert.deepEqual(m.calls,[]);
  }
}));
test('wrong bucket, traversal, content type and size fail before reservation',()=>setup(async({attempt})=>{
  for(const bad of [{kind:'reels'},{key:'../bad'},{key:'avatars/../oops.webp'},{contentType:'video/mp4'},
    {expectedBytes:0},{expectedBytes:50_000_001}]) {
    const m=mocks();await assert.rejects(createAttestedLocalMirror({attempt:{...attempt,...bad},journal:m.journal,r2:m.r2}));assert.deepEqual(m.calls,[]);
  }
}));
test('modified local file is refused before any journal write or R2 access',()=>setup(async({file,attempt})=>{
  fs.writeFileSync(file,Buffer.from('changed'));const m=mocks();
  await assert.rejects(createAttestedLocalMirror({attempt,journal:m.journal,r2:m.r2}));assert.deepEqual(m.calls,[]);
}));
test('incorrect declared source hash is refused before any journal write',()=>setup(async({attempt})=>{
  const m=mocks();await assert.rejects(createAttestedLocalMirror({attempt:{...attempt,expectedSha256:'0'.repeat(64)},journal:m.journal,r2:m.r2}),/SHA-256/);assert.deepEqual(m.calls,[]);
}));
test('symlink source cannot be followed into an R2 upload',()=>setup(async({file,dir,attempt})=>{
  const link=path.join(dir,'mirror-link.webp');fs.symlinkSync(file,link);
  const m=mocks();await assert.rejects(createAttestedLocalMirror({attempt:{...attempt,filePath:link},journal:m.journal,r2:m.r2}));assert.deepEqual(m.calls,[]);
}));
test('local file replacement after source snapshot cannot alter remote PUT bytes',()=>setup(async({file,data,attempt})=>{
  const m=mocks({headSize:data.length});const original=m.r2.uploadBuffer;
  m.r2.uploadBuffer=async req=>{fs.writeFileSync(file,Buffer.from('replacement'));assert.deepEqual(req.buffer,data);return original(req);};
  const result=await createAttestedLocalMirror({attempt,journal:m.journal,r2:m.r2});assert.equal(result.state,'observed');
}));
test('duplicate reservation refuses before PUT and does not unclaim a conflicting key',()=>setup(async({attempt})=>{
  const m=mocks({reserveFail:true});await assert.rejects(createAttestedLocalMirror({attempt,journal:m.journal,r2:m.r2}),/key already claimed/);assert.deepEqual(m.calls,['reserve']);
}));
test('failed pre-PUT durable state update never performs R2 I/O',()=>setup(async({attempt})=>{
  const m=mocks({beforePutFail:true});await assert.rejects(createAttestedLocalMirror({attempt,journal:m.journal,r2:m.r2}),/journal unavailable/);assert.deepEqual(m.calls,['reserve','possibly']);
}));
test('lost PUT acknowledgment is never retried and preserves reconciliation evidence',()=>setup(async({attempt})=>{
  const m=mocks({putFail:true});await assert.rejects(createAttestedLocalMirror({attempt,journal:m.journal,r2:m.r2}),e=>e.code==='R2_MIRROR_RECONCILIATION_REQUIRED');assert.deepEqual(m.calls,['reserve','possibly','PUT','reconcile']);assert.equal(m.getState(),'reconcile_required');
}));
test('HEAD failure is uncertain; no public mirror or automatic cleanup',()=>setup(async({attempt})=>{
  const m=mocks({headFail:true});await assert.rejects(createAttestedLocalMirror({attempt,journal:m.journal,r2:m.r2}),e=>e.code==='R2_MIRROR_RECONCILIATION_REQUIRED');assert.deepEqual(m.calls,['reserve','possibly','PUT','HEAD','reconcile']);
}));
test('ambiguous DB observation after successful PUT remains reserved for inspection',()=>setup(async({attempt})=>{
  const m=mocks({observeFail:true,headSize:attempt.expectedBytes});await assert.rejects(createAttestedLocalMirror({attempt,journal:m.journal,r2:m.r2}),e=>e.code==='R2_MIRROR_RECONCILIATION_REQUIRED');assert.deepEqual(m.calls,['reserve','possibly','PUT','HEAD','observed','reconcile']);
}));
test('failed reconciliation cannot retry or physically delete mirror objects',()=>setup(async({attempt})=>{
  const m=mocks({putFail:true,reconcileFail:true});await assert.rejects(createAttestedLocalMirror({attempt,journal:m.journal,r2:m.r2}),e=>e.code==='R2_MIRROR_RECONCILIATION_REQUIRED');assert.equal(m.calls.filter(c=>c==='PUT').length,1);assert.equal(m.calls.filter(c=>/delete|cleanup/.test(c)).length,0);
}));
test('database adapter uses state-conditional updates and does not provide destructive methods',async()=>{
  const calls=[];const db=makeMirrorJournal({async query(sql,values){calls.push({sql,values});return {rowCount:1,rows:[{state:'reserved'}]};}});
  await db.reserve({attemptId:ATT,mediaId:ID,ownerAccountId:OWNER,kind:'images',key:`avatars/${ID}.webp`,expectedBytes:90,expectedSha256:'f'.repeat(64),contentType:'image/webp'});
  await db.markPossiblyWritten(ATT);await db.markObserved(ATT,'etag',90);await db.markNeedsReconciliation(ATT);
  assert.equal(calls.length,4);assert.match(calls[0].sql,/INSERT INTO .*basubasa_r2_local_mirror_intents_review_v1/);
  assert.match(calls[1].sql,/state='reserved'/);assert.match(calls[2].sql,/state='possibly_written'/);assert.match(calls[3].sql,/state IN \('reserved','possibly_written'\)/);
  assert.equal(Object.hasOwn(db,'deleteObject'),false);assert.equal(Object.hasOwn(db,'releaseKey'),false);
});
test('database adapter refuses missing or conflicting updates rather than reporting success',async()=>{
  const journal=makeMirrorJournal({async query(){return {rowCount:0,rows:[]};}});
  await assert.rejects(journal.markObserved(ATT,'etag',90),e=>e.code==='R2_MIRROR_JOURNAL_CONFLICT');
});
test('review SQL includes local-row validation, cross-journal locking and immutable terminal states',()=>{
  const sql=fs.readFileSync(path.join(ROOT,'review_proposals/20261017_r2_local_mirror_intents_REVIEW_ONLY.sql'),'utf8');
  for(const term of ['basubasa_r2_claim_lock_review_v1','FOR SHARE',"m.storage_provider='local'",'source_media_id','expected_sha256','basubasa_r2_upload_attempts_review_v1','basubasa_media_object_key_reservations_v1',"OLD.state='possibly_written'",'BEFORE INSERT OR UPDATE OR DELETE','BEFORE INSERT ON public.basubasa_r2_upload_attempts_review_v1'])assert.ok(sql.includes(term),term);
  assert.doesNotMatch(sql,/\bGRANT\b\s+\w+\s+ON/);
  assert.doesNotMatch(sql,/\bDELETE FROM\b/i);
});
test('review mirror is unmounted and source upload fences continue to block deletion',()=>{
  for(const rel of ['backend/routes/media.js','backend/routes/reels.js','backend/routes/storyVideoUploads.js','backend/server.js'])
    assert.doesNotMatch(fs.readFileSync(path.join(ROOT,rel),'utf8'),/r2AttestedLocalMirror_REVIEW_ONLY/);
  const review=fs.readFileSync(path.join(ROOT,'review_proposals/r2AttestedLocalMirror_REVIEW_ONLY.cjs'),'utf8');
  assert.doesNotMatch(review,/\.deleteObject\s*\(|cleanupUnreferenced\s*\(/);
  assert.match(fs.readFileSync(path.join(ROOT,'backend/services/r2Storage.js'),'utf8'),/MEDIA_LEASE_PROTOCOL_UNACCEPTED/);
});
