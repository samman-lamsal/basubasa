'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const snapshot=require('../backend/services/attachmentSnapshot');
const tx=require('../backend/services/rightsReviewTransaction');
const ids=Array.from({length:6},(_,i)=>`00000000-0000-4000-8000-${String(i+1).padStart(12,'0')}`);
function fixture(kind,stage,fail=false) {
  const base={attemptId:ids[0],mediaId:ids[1],ownerAccountId:ids[2],kind:kind==='image'?'images':'reels',key:kind==='image'?`posts/images/${ids[1]}.webp`:`reels/videos/${ids[1]}.mp4`,contentType:kind==='image'?'image/webp':'video/mp4',expectedBytes:100,expectedSha256:'a'.repeat(64),filePath:'synthetic'};
  const thumbnail={...base,attemptId:ids[3],mediaId:ids[4],key:`reels/thumbnails/${ids[4]}.webp`,contentType:'image/webp'};
  const metadata=kind==='reel'?{video:{width:720,height:1280,durationMs:1000,sha256:base.expectedSha256},thumbnail:{width:100,height:100,sha256:base.expectedSha256}}:{width:720,height:1280,durationMs:1000,codec:'h264',bytes:100,sha256:base.expectedSha256};
  const original={...base},thumbOriginal={...thumbnail},events=[];
  function mutate(where){if(where===stage){for(const a of [base,thumbnail]){a.key='changed';a.mediaId=ids[5];a.expectedBytes=999;}if(kind==='reel'){metadata.video.width=1;metadata.thumbnail.height=1;}else metadata.durationMs=7;}}
  const client={async query(sql,p){
    events.push(sql.split(/\s+/)[0]);mutate('transaction');
    if(['BEGIN','COMMIT','ROLLBACK'].includes(sql)||sql.startsWith('SET LOCAL'))return {};
    if(fail)throw Error('synthetic transaction failure');
    if(sql.includes('basubasa_image_owner_admission'))return {rowCount:1,rows:[{allowed:true}]};
    if(sql.includes('SELECT id FROM public.accounts'))return {rowCount:1,rows:[{id:ids[2]}]};
    if(sql.includes('COUNT(*)'))return {rowCount:1,rows:[{n:0}]};
    if(sql.includes('INSERT INTO public.media_assets')) {
      const expected=p[0]===thumbOriginal.mediaId?thumbOriginal:original;
      assert.equal(p[0],expected.mediaId);assert.equal(p[1],ids[2]);assert.equal(p[2],expected.key);
      const row={id:p[0],owner_account_id:p[1],object_key:p[2],storage_provider:'r2',public_delivery_status:'pending',public_delivery_approved_at:null};
      if(kind==='reel'){assert.equal(p[5],100);Object.assign(row,{media_type:p[3],purpose:'reel',mime_type:p[4],size_bytes:p[5],width:p[6],height:p[7]});assert.equal(p[6],p[0]===original.mediaId?720:100);}
      else if(kind==='story'){assert.equal(p[3],100);Object.assign(row,{media_type:'video',purpose:'story',mime_type:'video/mp4',size_bytes:p[3],width:p[4],height:p[5]});}
      else {assert.equal(p[4],100);Object.assign(row,{purpose:p[3],size_bytes:p[4]});}
      return {rowCount:1,rows:[row]};
    }
    if(sql.includes('INSERT INTO public.story_video_uploads')){assert.equal(p[2],1000);return {rowCount:1,rows:[{media_id:p[0],owner_account_id:p[1],duration_ms:p[2],width:p[3],height:p[4]}]};}
    if(sql.includes('UPDATE public.story_video_upload_intents')){assert.equal(p[0],original.mediaId);assert.equal(p[2],original.key);return {rowCount:1,rows:[{media_id:p[0],object_key:p[2],status:'committed'}]};}
    throw Error('Unexpected synthetic SQL');
  },release(){events.push('release');}};
  const pool={connect:async()=>client,async query(sql,p){
    if(sql.includes('INSERT INTO')){mutate('reservation');return {rowCount:1,rows:[{media_id:p[0],owner_account_id:p[1],object_key:p[2],status:'uploading'}]};}
    assert.ok(sql.includes('needs_reconciliation'));assert.equal(p[0],original.mediaId);assert.equal(p[1],original.key);events.push('reconcile');return {};
  }};
  const journal={async confirmAttachedInTransaction(c,a,m){assert.equal(c,client);assert.ok([original.attemptId,thumbOriginal.attemptId].includes(a));assert.ok([original.mediaId,thumbOriginal.mediaId].includes(m));return {attempt_id:a,state:'attached'};}};
  const files={image:'r2AttestedImageAttachment_REVIEW_ONLY.cjs',reel:'r2AttestedReelPairAttachment_REVIEW_ONLY.cjs',story:'r2AttestedStoryVideoCompatibility_REVIEW_ONLY.cjs'};
  const module={exports:{}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../review_proposals',files[kind]),'utf8'),{module,exports:module.exports,require(name){
    if(name.endsWith('attachmentSnapshot'))return snapshot;
    if(name.endsWith('rightsReviewTransaction.js'))return tx;
    if(name.endsWith('r2CreateOnlyJournalUpload_REVIEW_ONLY.cjs'))return {async createAttestedJournaledUpload({attempt:a}){
      assert.equal(Object.isFrozen(a),true);assert.ok([original.key,thumbOriginal.key].includes(a.key));mutate('upload');return {state:'verified',attemptId:a.attemptId,mediaId:a.mediaId,requiresAttachmentTransaction:true};
    }};
    throw Error('Unexpected import');
  }});
  const args={pool,journal,r2:{uploadBuffer(){},headObject(){},getObject(){}},attempt:base,video:base,thumbnail,processedMetadata:metadata,authenticatedAccountId:ids[2],authenticatedAccountType:'normal',authenticatedAuthVersion:2,authenticatedSessionId:ids[5],purpose:'post_image',width:720,height:1280,reelId:ids[5],durationMs:1000,async insertReelAndRightsInTransaction(c,a){assert.equal(a.width,720);assert.equal(a.thumbnailHeight,100);return {reelId:a.reelId,accountId:ids[2],videoMediaId:a.videoMediaId,thumbnailMediaId:a.thumbnailMediaId,width:a.width,height:a.height,durationMs:a.durationMs,rightsAndAliasRevalidated:true};}};
  return {events,run:()=>Object.values(module.exports)[0](args)};
}
for(const kind of ['image','story','reel']) {
  for(const stage of ['upload','transaction',...(kind==='story'?['reservation']:[])])test(`${kind} attachment preserves identity after ${stage} mutation`,async()=>{
    const f=fixture(kind,stage);const result=await f.run();assert.equal(result.deliveryApproved,false);assert.ok(f.events.includes('COMMIT'));
  });
  test(`${kind} failure still rolls back mutated request`,async()=>{
    const f=fixture(kind,'transaction',true);await assert.rejects(f.run(),/synthetic transaction failure/);assert.ok(f.events.includes('ROLLBACK'));assert.ok(!f.events.includes('COMMIT'));if(kind==='story')assert.ok(f.events.includes('reconcile'));
  });
}
test('metadata getter is refused without executing it',()=>{
  const input={};Object.defineProperty(input,'video',{get(){assert.fail('getter');}});assert.throws(()=>snapshot.reel(input),/accessor refused/);
});
test('nested metadata snapshots are frozen independent copies',()=>{
  const input={video:{width:720},thumbnail:{height:100}};const result=snapshot.reel(input);input.video.width=1;assert.equal(result.video.width,720);assert.equal(Object.isFrozen(result.video),true);assert.equal(Object.isFrozen(result.thumbnail),true);
});
