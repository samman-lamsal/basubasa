'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const id='10000000-0000-4000-8000-000000000001';
function fixture(type='image',change={}){
 const bytes=Buffer.alloc(131080,7);
 if(type==='image'){bytes.write('RIFF',0);bytes.write('WEBP',8);}else bytes.write('ftyp',4);
 const digest=crypto.createHash('sha256').update(bytes).digest('hex');
 if(change.replaced)bytes[100]^=1;
 const media={id,media_type:type,mime_type:type==='image'?'image/webp':'video/mp4',purpose:type==='image'?'avatar':'reel',
  storage_provider:'local',object_key:type==='image'?`avatars/${id}.webp`:`reels/videos/${id}.mp4`,size_bytes:bytes.length};
 let opened=0,closed=0,stats=0;const reads=[];
 const baseline={size:bytes.length,mtimeMs:1,ctimeMs:2,ino:3,dev:4,isFile:()=>true};
 const io={realpath:async p=>p,open:async()=>{opened++;return {
  stat:async()=>({...baseline,...(++stats>1&&change.changedStat?{mtimeMs:99}:{} )}),
  read:async(buffer,offset,length,position)=>{
   reads.push(length);if(change.readError&&position>0)throw Error('synthetic IO failure');
   const count=change.truncated&&position>0?0:Math.min(length,bytes.length-position);
   if(count>0)bytes.copy(buffer,offset,position,position+count);return {bytesRead:count};
  },close:async()=>{closed++;}
 };}};
 const imports={'node:fs/promises':io,'node:fs':{constants:{O_RDONLY:0,O_NOFOLLOW:1}},'node:path':path.posix,'node:crypto':crypto,
  './imageSafetyLimits':require('../backend/services/imageSafetyLimits'),
  './reviewMediaStorageBinding':require('../backend/services/reviewMediaStorageBinding')};
 const m={exports:{}};
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../backend/services/localMediaReviewIntegrity.js'),'utf8'),{
  module:m,exports:m.exports,Buffer,require:n=>{assert(Object.hasOwn(imports,n));return imports[n];}
 });return {run:sha=>m.exports(media,sha===undefined?digest:sha),get opened(){return opened;},get closed(){return closed;},reads};
}
for(const type of ['image','video']){
 test(`${type}: matching complete scan digest passes with bounded reads and descriptor closure`,async()=>{
  const f=fixture(type);assert.equal(await f.run(),true);assert.equal(f.closed,1);assert(f.reads.every(n=>n<=65536));assert(f.reads.length>2);
 });
 test(`${type}: same-size same-signature replacement fails scan binding`,async()=>{
  const f=fixture(type,{replaced:true});await assert.rejects(f.run(),/LocalScanDigestMismatch/);assert.equal(f.closed,1);
 });
}
test('missing or malformed scan digest fails before local filesystem access',async()=>{
 for(const bad of [null,'','a'.repeat(63),'A'.repeat(64)]){const f=fixture();await assert.rejects(f.run(bad),/LocalScanDigestRequired/);assert.equal(f.opened,0);}
});
test('truncation, metadata changes and read errors fail and close the descriptor',async()=>{
 for(const change of [{truncated:true},{changedStat:true},{readError:true}]){const f=fixture('image',change);await assert.rejects(f.run());assert.equal(f.closed,1);}
});
