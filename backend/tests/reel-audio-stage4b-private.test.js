'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {Readable}=require('node:stream');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const run=promisify(execFile);
const {downloadPrivateR2,prepareMutedRendition,validateSnapshot}=require('../services/reelAudioPrivateRendition');
const {renderMutedReel,verifyVideoOnly}=require('../services/reelAudioMute');
const CASE='ce842dfd-d88c-4dbf-bf16-d40ad3594b6e';
const OWNER='ae842dfd-d88c-4dbf-bf16-d40ad3594b6e';
const SRC='de842dfd-d88c-4dbf-bf16-d40ad3594b6e';
const KEY=`reels/videos/${SRC}.mp4`;

function fakeR2(buf,invalid=false) {
 return {
  headObject:async()=>({ContentLength:buf.length}),
  getObjectStream:async({kind,key,range})=>{
   assert.equal(kind,'reels');assert.equal(key,KEY);
   const m=/^bytes=(\d+)-(\d+)$/.exec(range);
   assert.ok(m);
   const start=Number(m[1]),end=Number(m[2]);
   const slice=buf.subarray(start,end+1);
   return {ContentRange:invalid?'bad':`bytes ${start}-${end}/${buf.length}`,
    ContentLength:slice.length,Body:Readable.from([slice])};
  }
 };
}
function fixture(size){return {id:CASE,status:'mute_queued',reel_id:'ed842dfd-d88c-4dbf-bf16-d40ad3594b6e',
 owner_account_id:OWNER,source_video_media_id:SRC,account_id:OWNER,video_media_id:SRC,
 deleted_at:null,width:720,height:1280,storage_provider:'r2',media_status:'ready',
 media_deleted_at:null,object_key:KEY,size_bytes:size};}

test('Stage 4B private pipeline disabled until both explicit gates enabled',async()=>{
 const a=process.env.BASUBASA_REEL_AUDIO_STAGE4B_PREPARE_ENABLED;
 const b=process.env.BASUBASA_REEL_AUDIO_DELIVERY_HOLD_ENABLED;
 try {
  delete process.env.BASUBASA_REEL_AUDIO_STAGE4B_PREPARE_ENABLED;
  delete process.env.BASUBASA_REEL_AUDIO_DELIVERY_HOLD_ENABLED;
  await assert.rejects(prepareMutedRendition({caseId:CASE}),/must both be explicitly enabled/);
 } finally {
  if(a===undefined)delete process.env.BASUBASA_REEL_AUDIO_STAGE4B_PREPARE_ENABLED;else process.env.BASUBASA_REEL_AUDIO_STAGE4B_PREPARE_ENABLED=a;
  if(b===undefined)delete process.env.BASUBASA_REEL_AUDIO_DELIVERY_HOLD_ENABLED;else process.env.BASUBASA_REEL_AUDIO_DELIVERY_HOLD_ENABLED=b;
 }
});

test('chunked R2 read enforces response range and file size',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'basubasa-test-range-'));
 try {
  const data=Buffer.alloc(4*1024*1024+53,3);
  const out=path.join(dir,'video.mp4');
  await downloadPrivateR2({r2:fakeR2(data),key:KEY,expectedSize:data.length,destination:out});
  assert.deepEqual(await fs.readFile(out),data);
  await assert.rejects(downloadPrivateR2({r2:fakeR2(data,true),key:KEY,
   expectedSize:data.length,destination:path.join(dir,'bad.mp4')}),/Unexpected private R2 range/);
 }finally{await fs.rm(dir,{recursive:true,force:true});}
});

test('private renderer still produces video-only MP4, while legacy unjournaled upload stays fenced',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'basubasa-test-private-'));
 const oldA=process.env.BASUBASA_REEL_AUDIO_STAGE4B_PREPARE_ENABLED;
 const oldB=process.env.BASUBASA_REEL_AUDIO_DELIVERY_HOLD_ENABLED;
 try {
  const video=path.join(dir,'sample.mp4');
  const output=path.join(dir,'muted.mp4');
  await run('ffmpeg',['-hide_banner','-loglevel','error','-nostdin','-y','-f','lavfi',
   '-i','color=c=blue:s=160x288:r=10:d=1','-f','lavfi','-i',
   'sine=frequency=440:duration=1','-shortest','-c:v','mpeg4','-c:a','aac',video],
   {timeout:20000,maxBuffer:1024*1024});
  const result=await renderMutedReel(video,output);
  assert.equal(result.audioRemoved,true);
  assert.ok(result.bytes>0);
  await verifyVideoOnly(output);
  let operations=0;
  process.env.BASUBASA_REEL_AUDIO_STAGE4B_PREPARE_ENABLED='1';
  process.env.BASUBASA_REEL_AUDIO_DELIVERY_HOLD_ENABLED='1';
  await assert.rejects(prepareMutedRendition({caseId:CASE,
   pool:{async query(){operations++;}},r2:{async headObject(){operations++;}},
   uploadVerified:async()=>{operations++;},cleanupUnreferenced:async()=>{operations++;}}),
   error=>error.code==='R2_MUTED_RENDITION_JOURNAL_UNACCEPTED');
  assert.equal(operations,0,'legacy preparation may not query or upload despite flags');
 }finally{
  if(oldA===undefined)delete process.env.BASUBASA_REEL_AUDIO_STAGE4B_PREPARE_ENABLED;
  else process.env.BASUBASA_REEL_AUDIO_STAGE4B_PREPARE_ENABLED=oldA;
  if(oldB===undefined)delete process.env.BASUBASA_REEL_AUDIO_DELIVERY_HOLD_ENABLED;
  else process.env.BASUBASA_REEL_AUDIO_DELIVERY_HOLD_ENABLED=oldB;
  await fs.rm(dir,{recursive:true,force:true});
 }
});

test('changed private source snapshot remains invalid and cannot bypass source fence',async()=>{
 const changed={...fixture(2048),video_media_id:OWNER};
 assert.throws(()=>validateSnapshot(changed,CASE),/not eligible/);
 const savedA=process.env.BASUBASA_REEL_AUDIO_STAGE4B_PREPARE_ENABLED;
 const savedB=process.env.BASUBASA_REEL_AUDIO_DELIVERY_HOLD_ENABLED;
 try {
  process.env.BASUBASA_REEL_AUDIO_STAGE4B_PREPARE_ENABLED='1';
  process.env.BASUBASA_REEL_AUDIO_DELIVERY_HOLD_ENABLED='1';
  let called=false;
  await assert.rejects(prepareMutedRendition({caseId:CASE,
   pool:{query:async()=>({rowCount:1,rows:[changed]})},
   r2:fakeR2(Buffer.alloc(2048)),uploadVerified:async()=>{called=true;},
   cleanupUnreferenced:async()=>{} }),e=>e.code==='R2_MUTED_RENDITION_JOURNAL_UNACCEPTED');
  assert.equal(called,false);
 }finally{
  if(savedA===undefined)delete process.env.BASUBASA_REEL_AUDIO_STAGE4B_PREPARE_ENABLED;
  else process.env.BASUBASA_REEL_AUDIO_STAGE4B_PREPARE_ENABLED=savedA;
  if(savedB===undefined)delete process.env.BASUBASA_REEL_AUDIO_DELIVERY_HOLD_ENABLED;
  else process.env.BASUBASA_REEL_AUDIO_DELIVERY_HOLD_ENABLED=savedB;
 }
});
