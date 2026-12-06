'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const moduleToTest=require('../services/reelAudioPublication');
const {publishApprovedMutedReel,validate,enabled}=moduleToTest;
const ids={id:crypto.randomUUID(),reel:crypto.randomUUID(),owner:crypto.randomUUID(),source:crypto.randomUUID(),muted:crypto.randomUUID(),reviewer:crypto.randomUUID()};
const valid=()=>({id:ids.id,case_status:'rendered',reel_id:ids.reel,owner_account_id:ids.owner,
    source_video_media_id:ids.source,muted_video_media_id:ids.muted,
    reel_owner_id:ids.owner,video_media_id:ids.source,reel_deleted_at:null,
    owner_status:'active',owner_not_suspended:true,source_owner_id:ids.owner,
    source_status:'ready',source_deleted_at:null,muted_owner_id:ids.owner,storage_provider:'r2',
    object_key:`reels/videos/${ids.muted}.mp4`,media_type:'video',purpose:'reel',
    mime_type:'video/mp4',size_bytes:2048,muted_media_status:'ready',muted_deleted_at:null,
    public_delivery_status:'approved',public_delivery_approved_at:new Date()});
function mock({pre=valid(),locked=valid(),scan=true,review=true,swap=1,caseUpdate=1,
    contentLength=2048,mime='video/mp4',failBegin=false,failCommit=false,failRollback=false}={}) {
    const calls=[],state={};
    const db={query:async(sql,args)=>{
      calls.push(['pool',sql,args]);
      if(sql.includes('stage4b3-snapshot'))return {rowCount:pre?1:0,rows:pre?[pre]:[]};
      throw Error('Unexpected preflight SQL');
    },connect:async()=>({
      query:async(sql,args=[])=>{
        calls.push(['tx',sql,args]);
        if(sql==='BEGIN'&&failBegin)throw Error('Synthetic BEGIN failure');
        if(sql==='COMMIT'&&failCommit)throw Error('Synthetic COMMIT acknowledgement loss');
        if(sql==='ROLLBACK'&&failRollback)throw Error('Synthetic ROLLBACK failure');
        if(sql.includes('stage4b3-snapshot'))return {rowCount:locked?1:0,rows:locked?[locked]:[]};
        if(sql.includes('stage4b3-clear-scan'))return {rowCount:scan?1:0};
        if(sql.includes('stage4b3-last-review'))return {rowCount:review?1:0,rows:review?[{decision:'approve',reviewer_account_id:ids.reviewer}]:[]};
        if(sql.includes('stage4b3-swap'))return {rowCount:swap};
        if(sql.includes('stage4b3-case-mutated'))return {rowCount:caseUpdate};
        if(sql.includes('stage4b3-audit'))return {rowCount:1};
        return {rowCount:0};
      },release:error=>{state.released=true;state.releaseError=error;}
    })};
    const r2={headObject:async(args)=>{calls.push(['r2','headObject',args]);return {ContentLength:contentLength,ContentType:mime};}};
    return {db,r2,calls,state};
}
const run=async m=>publishApprovedMutedReel({caseId:ids.id,pool:m.db,r2:m.r2});
const has=(m,txt)=>m.calls.some(c=>c[1].includes(txt));
const flags=['BASUBASA_REEL_AUDIO_DELIVERY_HOLD_ENABLED','BASUBASA_REEL_AUDIO_STAGE4B_REVIEW_ENABLED','BASUBASA_REEL_AUDIO_STAGE4B_PUBLISH_ENABLED'];
async function withFlags(fn){const prev=flags.map(k=>process.env[k]);flags.forEach(k=>process.env[k]='1');try{return await fn();}finally{flags.forEach((k,i)=>prev[i]===undefined?delete process.env[k]:process.env[k]=prev[i]);}}

test('publication disabled by default and requires all three flags',async()=>{
    for(const removed of flags){await withFlags(async()=>{delete process.env[removed];assert.equal(enabled(),false);const m=mock();await assert.rejects(run(m),/disabled/);assert.equal(m.calls.length,0);});}
});
test('a reviewed, clear, approved rendition swaps exactly one Reel pointer and retains original evidence',async()=>withFlags(async()=>{
  const m=mock();const r=await run(m);
  assert.equal(r.status,'muted');assert.equal(r.sourceRetained,true);
  assert.equal(r.sourceMediaId,ids.source);assert.equal(r.mutedMediaId,ids.muted);
  assert.equal(m.calls.filter(c=>c[1].includes('stage4b3-swap')).length,1);
  assert.equal(m.calls.filter(c=>c[1].includes('stage4b3-case-mutated')).length,1);
  assert.ok(has(m,'stage4b3-audit'));assert.ok(has(m,'COMMIT'));assert.ok(!has(m,'ROLLBACK'));
  assert.deepEqual(m.calls.find(c=>c[0]==='r2')[2],{kind:'reels',key:`reels/videos/${ids.muted}.mp4`});
  assert.ok(has(m,'FOR UPDATE OF c,r,source,muted'));
  assert.ok(has(m,'FOR SHARE'));
  assert.ok(m.state.released);
}));
test('denies missing clear scan or moderator approval without swapping public pointers',async()=>withFlags(async()=>{
  for(const opts of [{scan:false},{review:false}]){
    const m=mock(opts);await assert.rejects(run(m),/required/);
    assert.equal(has(m,'stage4b3-swap'),false);assert.ok(has(m,'ROLLBACK'));assert.ok(m.state.released);
  }
}));
test('denies stale cases, wrong owner, and unapproved renditions before R2 read',async()=>withFlags(async()=>{
  for(const field of ['case_status','video_media_id','reel_owner_id','muted_owner_id','public_delivery_status','object_key']){
    const broken=valid();broken[field]='invalid';const m=mock({pre:broken});
    await assert.rejects(run(m));assert.equal(has(m,'headObject'),false);assert.equal(has(m,'BEGIN'),false);
  }
}));
test('fails closed on remote mismatch or media changed under row lock',async()=>withFlags(async()=>{
  const mismatch=mock({contentLength:999});await assert.rejects(run(mismatch),/R2 rendition/);
  assert.equal(has(mismatch,'BEGIN'),false);
  const different=valid();different.size_bytes=1234;
  const stale=mock({locked:different});await assert.rejects(run(stale),/changed/);
  assert.ok(has(stale,'ROLLBACK'));assert.equal(has(stale,'stage4b3-swap'),false);
}));
test('atomic transaction rolls back when pointer CAS or case transition fails',async()=>withFlags(async()=>{
  for(const options of [{swap:0},{caseUpdate:0}]){
    const m=mock(options);await assert.rejects(run(m),/changed/);
    assert.ok(has(m,'ROLLBACK'));assert.equal(has(m,'COMMIT'),false);
    assert.equal(has(m,'stage4b3-audit'),false);
  }
}));
test('uncertain COMMIT never rolls back and discards the connection',async()=>withFlags(async()=>{
  const m=mock({failCommit:true});
  await assert.rejects(run(m),/Synthetic COMMIT acknowledgement loss/);
  assert.ok(has(m,'COMMIT'));assert.equal(has(m,'ROLLBACK'),false);
  assert.equal(m.state.releaseError?.message,'Synthetic COMMIT acknowledgement loss');
}));
test('failed BEGIN discards the connection without a rollback',async()=>withFlags(async()=>{
  const m=mock({failBegin:true});
  await assert.rejects(run(m),/Synthetic BEGIN failure/);
  assert.equal(has(m,'ROLLBACK'),false);
  assert.equal(m.state.releaseError?.message,'Synthetic BEGIN failure');
}));
test('a failed rollback discards the connection while preserving the original error',async()=>withFlags(async()=>{
  const m=mock({scan:false,failRollback:true});
  await assert.rejects(run(m),/Genuine completed and clear media scan required/);
  assert.ok(has(m,'ROLLBACK'));
  assert.equal(m.state.releaseError?.message,'Synthetic ROLLBACK failure');
}));
test('scan SQL and review are mandatory; no HTTP route, scheduler or raw media deletion',()=>{
    const s=fs.readFileSync(path.join(__dirname,'../services/reelAudioPublication.js'),'utf8');
    assert.match(s,/review_frame_numbers/);assert.match(s,/model_provider='openai'/);
    assert.match(s,/media_delivery_reviews/);assert.match(s,/muted_at=clock_timestamp\(\)/);
    assert.doesNotMatch(s,/router\.(post|put|patch|get)/);
    assert.doesNotMatch(s,/DELETE FROM public\.media_assets/i);
    assert.doesNotMatch(s,/setInterval\(/);
});
