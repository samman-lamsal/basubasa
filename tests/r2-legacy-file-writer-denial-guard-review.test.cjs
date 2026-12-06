'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const ROOT=path.join(__dirname,'..');
const gate=require('../backend/services/r2LegacyWriterFence.js');
const ENV='BASUBASA_REFUSE_UNJOURNALED_R2_FILE_WRITES';
async function withEnv(value,task){
  const old=process.env[ENV];
  if(value===undefined)delete process.env[ENV];else process.env[ENV]=value;
  try{return await task();}finally{if(old===undefined)delete process.env[ENV];else process.env[ENV]=old;}
}
function fromSource(name,modules){
  const code=fs.readFileSync(path.join(ROOT,name),'utf8');
  const mod={exports:{}};
  const factory=vm.runInThisContext('(function(require,module,exports,process,console,__dirname){\n'+code+'\n})',{filename:name});
  factory(id=>{if(!(id in modules))throw Error('Unexpected import: '+id);return modules[id];},mod,mod.exports,process,console,path.join(ROOT,path.dirname(name)));
  return mod.exports;
}
test('denial is off by default and cannot be activated as an upload entitlement',()=>withEnv(undefined,()=>{
  assert.equal(gate.isLegacyRefusalActive(),false);
  assert.doesNotThrow(()=>gate.refuseLegacyR2Write('test'));
  const src=fs.readFileSync(path.join(ROOT,'backend/services/r2LegacyWriterFence.js'),'utf8');
  assert.match(src,/STRICT_RELEASE_APPROVED_IN_SOURCE = false/);
}));
test('only the explicit denial value 1 blocks legacy; it never opens reviewed route latches',async()=>{
  for(const value of ['0','enabled','true','']){
    await withEnv(value,()=>assert.equal(gate.isLegacyRefusalActive(),false));
  }
  await withEnv('1',()=>{
    assert.equal(gate.isLegacyRefusalActive(),true);
    assert.throws(()=>gate.refuseLegacyR2Write('fixture'),e=>e.code==='R2_LEGACY_WRITER_DISABLED'&&e.source==='fixture');
  });
  for(const file of ['r2AttestedReelRouteReview.js','r2AttestedStoryVideoRouteReview.js','r2AttestedImageRouteReview.js']){
    const src=fs.readFileSync(path.join(ROOT,'backend/services',file),'utf8');
    assert.match(src,/RELEASE_APPROVED_IN_SOURCE = false/);
  }
});
test('legacy uploadVerified refuses before any remote call when denial active',()=>withEnv('1',async()=>{
  let remote=0;
  const upload=fromSource('backend/services/r2FirstMedia.js',{
    './r2Storage':{async uploadFile(){remote++},async headObject(){remote++}},
    './r2LegacyWriterFence':gate
  }).uploadVerified;
  await assert.rejects(upload({kind:'images',key:'posts/images/x.webp',filePath:'/x',contentType:'image/webp'}),{code:'R2_LEGACY_WRITER_DISABLED'});
  assert.equal(remote,0);
}));
test('legacy uploadVerified retains existing default behavior, preserving source-only review',()=>withEnv(undefined,async()=>{
  const calls=[];
  const upload=fromSource('backend/services/r2FirstMedia.js',{
    './r2Storage':{async uploadFile(){calls.push('put');return {provider:'r2',key:'k',sizeBytes:12};},async headObject(){calls.push('head');return {ContentLength:12};}},
    './r2LegacyWriterFence':gate
  }).uploadVerified;
  const value=await upload({kind:'images',key:'k',filePath:'/unused',contentType:'image/webp'});
  assert.equal(value.key,'k');assert.deepEqual(calls,['put','head']);
}));
function mockedStorage(){
  const calls=[];
  class S3Client{constructor(){calls.push('sdk-client')}async send(command){calls.push(['send',command]);return {}}}
  class PutObjectCommand{constructor(input){this.input=input}}
  class HeadObjectCommand{constructor(input){this.input=input}}
  class GetObjectCommand{constructor(input){this.input=input}}
  const mockFs={
    readFileSync(){calls.push('config-read');return [
      'R2_ENDPOINT=https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com',
      'R2_ACCESS_KEY_ID=test', 'R2_SECRET_ACCESS_KEY=test',
      'R2_IMAGES_BUCKET=basubasa-backend-test','R2_REELS_BUCKET=basubasa-backend-test'
    ].join('\n')},
    createReadStream(){calls.push('file-stream');return {};},
    promises:{async stat(){calls.push('file-stat');return {isFile:()=>true,size:12};}}
  };
  const storage=fromSource('backend/services/r2Storage.js',{
    'node:fs':mockFs,'node:path':path,
    '@aws-sdk/client-s3':{S3Client,PutObjectCommand,HeadObjectCommand,GetObjectCommand},
    '@aws-sdk/s3-request-presigner':{getSignedUrl:async()=>''},
    './r2LegacyWriterFence':gate,
    './r2JournaledBufferFence':require('../backend/services/r2JournaledBufferFence.js')
  });
  return {storage,calls};
}
test('lowest-level uploadFile refuses before stat, stream, config, or SDK calls',()=>withEnv('1',async()=>{
  const {storage,calls}=mockedStorage();
  await assert.rejects(storage.uploadFile({kind:'images',key:'posts/images/test.webp',filePath:'/x',contentType:'image/webp'}),{code:'R2_LEGACY_WRITER_DISABLED'});
  assert.deepEqual(calls,[]);
}));
test('default uploadFile remains create-only, and denial is reversible without enabling publication',async()=>{
  const {storage,calls}=mockedStorage();
  await withEnv(undefined,()=>storage.uploadFile({kind:'images',key:'posts/images/test.webp',filePath:'/x',contentType:'image/webp'}));
  const put=calls.find(x=>Array.isArray(x)&&x[0]==='send')?.[1].input;
  assert.equal(put.IfNoneMatch,'*');
  assert.equal(put.Bucket,'basubasa-backend-test');
  assert.equal(put.ContentLength,12);
  const before=calls.length;
  await withEnv('1',()=>assert.rejects(storage.uploadFile({kind:'images',key:'posts/images/test2.webp',filePath:'/x',contentType:'image/webp'}),{code:'R2_LEGACY_WRITER_DISABLED'}));
  assert.equal(calls.length,before);
});
test('denial flag does not authorize unjournaled uploadBuffer as journal proof',async()=>withEnv('1',()=>{
  const {storage,calls}=mockedStorage();
  // Explicitly document remaining capability gap rather than pretending strict denial
  // proves every R2 transport has a journal. This method must be restricted later.
  assert.equal(typeof storage.uploadBuffer,'function');
  const route=fs.readFileSync(path.join(ROOT,'backend/routes/reels.js'),'utf8');
  assert.match(route,/attestedReelRoute\.isEnabledFor\(/);
  assert.equal(calls.length,0);
}));
test('legacy mirror and private muted rendition remain source-closed',()=>{
  const mirror=fs.readFileSync(path.join(ROOT,'backend/services/r2Mirror.js'),'utf8');
  const muted=fs.readFileSync(path.join(ROOT,'backend/services/reelAudioPrivateRendition.js'),'utf8');
  assert.match(mirror,/MIRROR_JOURNAL_RELEASE_APPROVED_IN_SOURCE = false/);
  assert.match(muted,/MUTED_RENDITION_JOURNAL_RELEASE_APPROVED_IN_SOURCE = false/);
});
