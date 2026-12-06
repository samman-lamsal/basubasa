'use strict';
const {test,before,after}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const crypto=require('node:crypto');
const {execFileSync}=require('node:child_process');
const {createAttestedMutedRendition}=require('../review_proposals/r2AttestedMutedRendition_REVIEW_ONLY.cjs');
const {prepareMutedRendition}=require('../backend/services/reelAudioPrivateRendition.js');
const ROOT=path.resolve(__dirname,'..');
const ID={caseId:crypto.randomUUID(),owner:crypto.randomUUID(),source:crypto.randomUUID(),rendition:crypto.randomUUID(),attempt:crypto.randomUUID(),reel:crypto.randomUUID()};
let dir,file,audioFile,bytes;
let input;
before(()=>{
  dir=fs.mkdtempSync(path.join(os.tmpdir(),'basubasa-muted-evidence-test-'));
  file=path.join(dir,'muted.mp4');audioFile=path.join(dir,'with-audio.mp4');
  execFileSync('ffmpeg',['-hide_banner','-loglevel','error','-nostdin','-f','lavfi','-i','color=c=black:s=160x288:r=10:d=0.5','-c:v','mpeg4','-an',file],{timeout:10000});
  execFileSync('ffmpeg',['-hide_banner','-loglevel','error','-nostdin','-f','lavfi','-i','color=c=blue:s=160x288:r=10:d=0.5', '-f','lavfi','-i','sine=frequency=440:duration=0.5','-shortest','-c:v','mpeg4','-c:a','aac',audioFile],{timeout:10000});
  bytes=fs.readFileSync(file);
  input={caseId:ID.caseId,renditionId:ID.rendition,attemptId:ID.attempt,ownerAccountId:ID.owner,sourceVideoMediaId:ID.source,filePath:file,width:160,height:288};
});
after(()=>{if(dir)fs.rmSync(dir,{recursive:true,force:true});});
function fixture(overrides={}) {return {id:ID.caseId,status:'mute_queued',reel_id:ID.reel,
  owner_account_id:ID.owner,source_video_media_id:ID.source,video_media_id:ID.source,
  account_id:ID.owner,deleted_at:null,storage_provider:'r2',media_status:'ready',
  media_deleted_at:null,object_key:`reels/videos/${ID.source}.mp4`,size_bytes:3456,
  width:160,height:288,muted_video_media_id:null,...overrides};}
function mock(options={}) {
  const calls=[],state={release:undefined,commits:0,rollbacks:0,puts:0};
  let snapshot=fixture(options.snapshot||{});
  const db={
    async query(sql){calls.push('pre:'+ (sql.includes('JOIN public.reels')?'snapshot':'account'));
      if(sql.includes('JOIN public.reels'))return {rowCount:1,rows:[snapshot]};
      assert.match(sql,/deletion_requested_at IS NULL AND deactivated_at IS NULL/);
      return {rowCount:options.preAccountBlocked?0:1,rows:[{id:ID.owner}]};},
    async connect(){return {async query(sql,args){
      if(sql==='BEGIN') {calls.push('BEGIN');return {rowCount:0,rows:[]};}
      if(sql.startsWith('SET LOCAL')) {calls.push('timeout');return {rowCount:0,rows:[]};}
      if(sql.includes('JOIN public.reels')){calls.push('lock-case');return {rowCount:1,rows:[fixture(options.lockedSnapshot||{})]};}
      if(sql.includes('FROM public.accounts')){assert.match(sql,/deletion_requested_at IS NULL AND deactivated_at IS NULL/);calls.push('lock-account');return {rowCount:options.restrictedAfterUpload?0:1,rows:[{id:ID.owner}]};}
      if(sql.includes('FROM public.media_assets') && sql.includes('FOR SHARE')){calls.push('lock-source');return {rowCount:options.sourceMissing?0:1,rows:[{id:ID.source}]};}
      if(sql.includes('INSERT INTO public.media_assets')){calls.push('media');return {rowCount:1,rows:[{
        id:ID.rendition,owner_account_id:ID.owner,object_key:`reels/videos/${ID.rendition}.mp4`,purpose:'reel',mime_type:'video/mp4',size_bytes:bytes.length,public_delivery_status:'pending'}]};}
      if(sql.includes('INSERT INTO public.media_safety_jobs')){calls.push('safety-insert');return {rowCount:1,rows:[]};}
      if(sql.includes('SELECT status FROM public.media_safety_jobs')){calls.push('safety-check');return {rowCount:1,rows:[{status:options.safetyNotQueued?'review':'queued'}]};}
      if(sql.includes('UPDATE public.basubasa_reel_audio_cases')){calls.push('case-update');return {rowCount:options.caseUpdateFail?0:1,rows:[{id:ID.caseId}]};}
      if(sql.includes('INSERT INTO public.basubasa_reel_audio_events')){calls.push('event');return {rowCount:1,rows:[]};}
      if(sql==='COMMIT'){calls.push('COMMIT');state.commits++;if(options.commitAckLost)throw Error('lost commit ack');return {rowCount:0,rows:[]};}
      if(sql==='ROLLBACK'){calls.push('ROLLBACK');state.rollbacks++;return {rowCount:0,rows:[]};}
      throw Error('Unrecognized database query');
    },release(err){state.release=err||'healthy';}};}
  };
  const journal={
    async reserve(){calls.push('reserve');if(options.reserveFail)throw Error('key collision');return {};},
    async markPossiblyWritten(){calls.push('possibly');if(options.beforePutFail)throw Error('journal not durable');return {};},
    async markVerified(){calls.push('verified');return {};},
    async markNeedsReconciliation(){calls.push('reconcile');return {};},
    async confirmAttachedInTransaction(){calls.push('attach');if(options.badAttachment)return {state:'verified',attempt_id:ID.attempt};return {state:'attached',attempt_id:ID.attempt};}
  };
  const r2={
    async uploadBuffer({kind,key,buffer,contentType}){calls.push('PUT');state.puts++;assert.equal(kind,'reels');assert.equal(contentType,'video/mp4');assert.equal(key,`reels/videos/${ID.rendition}.mp4`);assert.deepEqual(buffer,bytes);if(options.putFail)throw Error('R2 PUT ack lost');return {provider:'r2',key};},
    async headObject(){calls.push('HEAD');if(options.headFail)throw Error('R2 HEAD failed');return {ETag:'"safe-etag"',ContentLength:options.wrongHeadSize?0:bytes.length};}
  };
  return {db,journal,r2,calls,state};
}
const call=(m,override={})=>createAttestedMutedRendition({pool:m.db,journal:m.journal,r2:m.r2,...input,...override});
test('legacy muted-rendition uploader is hard-fenced despite stage flags, before DB or R2',async()=>{
  const previous={a:process.env.BASUBASA_REEL_AUDIO_STAGE4B_PREPARE_ENABLED,b:process.env.BASUBASA_REEL_AUDIO_DELIVERY_HOLD_ENABLED};
  const source=fs.readFileSync(path.join(ROOT,'backend/services/reelAudioPrivateRendition.js'),'utf8');
  assert.match(source,/MUTED_RENDITION_JOURNAL_RELEASE_APPROVED_IN_SOURCE\s*=\s*false/);
  let count=0;
  try{
    process.env.BASUBASA_REEL_AUDIO_STAGE4B_PREPARE_ENABLED='1';
    process.env.BASUBASA_REEL_AUDIO_DELIVERY_HOLD_ENABLED='1';
    await assert.rejects(prepareMutedRendition({caseId:ID.caseId,pool:{async query(){count++;}},r2:{async headObject(){count++;}},uploadVerified:async()=>{count++;},cleanupUnreferenced:async()=>{count++;}}),e=>e.code==='R2_MUTED_RENDITION_JOURNAL_UNACCEPTED');
    assert.equal(count,0);
  }finally{previous.a===undefined?delete process.env.BASUBASA_REEL_AUDIO_STAGE4B_PREPARE_ENABLED:process.env.BASUBASA_REEL_AUDIO_STAGE4B_PREPARE_ENABLED=previous.a;previous.b===undefined?delete process.env.BASUBASA_REEL_AUDIO_DELIVERY_HOLD_ENABLED:process.env.BASUBASA_REEL_AUDIO_DELIVERY_HOLD_ENABLED=previous.b;}
});
test('attested private rendition commits safety job, case and journal in same transaction',async()=>{
  const m=mock(); const v=await call(m);
  assert.equal(v.status,'rendered');assert.equal(v.publiclyReleased,false);
  assert.equal(v.deliveryApproved,false);assert.equal(v.physicalDeletionAuthorized,false);
  assert.deepEqual(m.calls,['pre:snapshot','pre:account','reserve','possibly','PUT','HEAD','verified','BEGIN','timeout','lock-case','lock-account','lock-source','media','safety-insert','safety-check','case-update','event','attach','COMMIT']);
  assert.equal(m.state.commits,1);assert.equal(m.state.puts,1);assert.equal(m.state.release,'healthy');
});
test('another case owner, source, or unrecognized dimensions refused before reservation and R2',async()=>{
  for(const bad of [{ownerAccountId:ID.source},{sourceVideoMediaId:ID.owner},{width:720},{height:0},{attemptId:'bad'}, {renditionId:ID.source}]){
    const m=mock();await assert.rejects(call(m,bad));assert.ok(!m.calls.includes('reserve'));assert.equal(m.state.puts,0);
  }
});
test('banned owner is refused at preflight before reserving the object key',async()=>{const m=mock({preAccountBlocked:true});await assert.rejects(call(m),/active account/);assert.equal(m.state.puts,0);assert.ok(!m.calls.includes('reserve'));});
test('candidate MP4 containing audible stream is refused before any journal reservation',async()=>{const m=mock();await assert.rejects(call(m,{filePath:audioFile}),/Audio removal verification failed/);assert.equal(m.state.puts,0);assert.ok(!m.calls.includes('reserve'));});
test('symlink input cannot be followed before attempting durable reservation',async()=>{const m=mock();const p=path.join(dir,'symlink.mp4');fs.symlinkSync(file,p);try{await assert.rejects(call(m,{filePath:p}));}finally{fs.unlinkSync(p);}assert.equal(m.state.puts,0);});
test('file modification does not affect uploaded immutable snapshotted bytes',async()=>{const m=mock();const original=m.r2.uploadBuffer;m.r2.uploadBuffer=async req=>{fs.writeFileSync(file,Buffer.from('changed temporarily'));try{return await original(req);}finally{fs.writeFileSync(file,bytes);}};await call(m);assert.equal(m.state.puts,1);});
test('journal reserve collision refuses before a remote write',async()=>{const m=mock({reserveFail:true});await assert.rejects(call(m),/key collision/);assert.equal(m.state.puts,0);assert.ok(!m.calls.includes('reconcile'));});
test('failed durable possibly-written state prevents any remote write',async()=>{const m=mock({beforePutFail:true});await assert.rejects(call(m),/journal not durable/);assert.equal(m.state.puts,0);});
test('ambiguous PUT acknowledgment fences journal without retry or publication',async()=>{const m=mock({putFail:true});await assert.rejects(call(m),e=>e.code==='R2_UPLOAD_RECONCILIATION_REQUIRED');assert.equal(m.state.puts,1);assert.ok(m.calls.includes('reconcile'));assert.ok(!m.calls.includes('BEGIN'));});
test('failed HEAD after PUT requests reconciliation, never starts media transaction',async()=>{const m=mock({headFail:true});await assert.rejects(call(m),e=>e.code==='R2_UPLOAD_RECONCILIATION_REQUIRED');assert.equal(m.state.puts,1);assert.ok(m.calls.includes('reconcile'));assert.ok(!m.calls.includes('BEGIN'));});
test('post-upload restriction rolls back case, media and safety changes, retaining journal',async()=>{const m=mock({restrictedAfterUpload:true});await assert.rejects(call(m),/owner status lock/);assert.equal(m.state.rollbacks,1);assert.equal(m.state.commits,0);assert.ok(m.calls.includes('verified'));assert.ok(!m.calls.includes('attach'));});
test('failed media/source revalidation aborts transaction, never attaches journal',async()=>{const m=mock({sourceMissing:true});await assert.rejects(call(m),/source lock/);assert.equal(m.state.rollbacks,1);assert.ok(!m.calls.includes('attach'));});
test('safety job not queued refuses attachment, approval or case mutation',async()=>{const m=mock({safetyNotQueued:true});await assert.rejects(call(m),/not queued/);assert.equal(m.state.rollbacks,1);assert.ok(!m.calls.includes('case-update'));});
test('case state changed after remote upload rolls back all DB rows',async()=>{const m=mock({caseUpdateFail:true});await assert.rejects(call(m),/case update/);assert.equal(m.state.rollbacks,1);assert.ok(!m.calls.includes('attach'));});
test('forged attached-journal confirmation causes rollback, no commit',async()=>{const m=mock({badAttachment:true});await assert.rejects(call(m),/not attached/);assert.equal(m.state.rollbacks,1);assert.equal(m.state.commits,0);});
test('uncertain COMMIT acknowledgment discards PostgreSQL connection and never retries PUT',async()=>{const m=mock({commitAckLost:true});await assert.rejects(call(m),/lost commit ack/);assert.equal(m.state.puts,1);assert.equal(m.state.commits,1);assert.ok(m.state.release instanceof Error);});
test('review-only module remains unmounted; no public swap, R2 delete or release switch',()=>{
  const module=fs.readFileSync(path.join(ROOT,'review_proposals/r2AttestedMutedRendition_REVIEW_ONLY.cjs'),'utf8');
  for(const rel of ['backend/server.js','backend/routes/reelAudioRights.js','backend/services/reelAudioWorkflowCoordinator.js','backend/routes/reels.js'])assert.doesNotMatch(fs.readFileSync(path.join(ROOT,rel),'utf8'),/r2AttestedMutedRendition_REVIEW_ONLY/);
  assert.doesNotMatch(module,/\.deleteObject\s*\(|cleanupUnreferenced\s*\(|UPDATE public\.reels/);
  assert.match(fs.readFileSync(path.join(ROOT,'backend/services/r2Storage.js'),'utf8'),/MEDIA_LEASE_PROTOCOL_UNACCEPTED/);
});
