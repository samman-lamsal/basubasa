'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
function fixture(){
 const calls=[];class Command{constructor(input){this.input=input;}}
 class S3Client{async send(command,options){calls.push({command,options});if(options?.abortSignal?.aborted)throw Object.assign(Error('synthetic abort'),{name:'AbortError'});return {};}}
 const module={exports:{}};
 const imports={
  'node:fs':{readFileSync:()=>['R2_ENDPOINT=https://synthetic.r2.cloudflarestorage.com','R2_ACCESS_KEY_ID=synthetic','R2_SECRET_ACCESS_KEY=synthetic','R2_REELS_BUCKET=synthetic-reels','R2_IMAGES_BUCKET=synthetic-images'].join('\n')},
  'node:path':path,'./r2LegacyWriterFence':{refuseLegacyR2Write(){throw Error('writes forbidden');}},
  './r2JournaledBufferFence':{consumeForBufferWrite(){throw Error('writes forbidden');}},
  '@aws-sdk/client-s3':{S3Client,HeadObjectCommand:Command,GetObjectCommand:Command,PutObjectCommand:Command},
  '@aws-sdk/s3-request-presigner':{getSignedUrl(){throw Error('signing forbidden');}}
 };
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../backend/services/r2Storage.js'),'utf8'),{
  module,exports:module.exports,__dirname:path.join(__dirname,'../backend/services'),Buffer,URL,AbortSignal,
  require(name){assert(Object.hasOwn(imports,name));return imports[name];}
 });return {r2:module.exports,calls};
}
const key='avatars/10000000-0000-4000-8000-000000000001.webp';
test('actual storage adapter forwards identical abort signal to SDK HEAD and conditional GET',async()=>{
 const {r2,calls}=fixture(),controller=new AbortController();
 await r2.headObject({kind:'images',key,abortSignal:controller.signal});
 await r2.getObject({kind:'images',key,ifMatch:'"fixture"',abortSignal:controller.signal});
 assert.equal(calls.length,2);for(const c of calls)assert.equal(c.options.abortSignal,controller.signal);
 assert.equal(calls[1].command.input.IfMatch,'"fixture"');
 assert.equal(calls[1].command.input.Key,key);assert.equal(calls[1].command.input.Bucket,'synthetic-images');
});
test('standalone HEAD receives a default deadline signal',async()=>{
 const {r2,calls}=fixture();await r2.headObject({kind:'images',key});
 assert(calls[0].options.abortSignal instanceof AbortSignal);
 assert.equal(calls[0].options.abortSignal.aborted,false);
});
test('aborted request is not retried or changed to an unconditional GET',async()=>{
 const {r2,calls}=fixture(),controller=new AbortController();controller.abort();
 await assert.rejects(r2.getObject({kind:'images',key,ifMatch:'"fixture"',abortSignal:controller.signal}),{name:'AbortError'});
 assert.equal(calls.length,1);assert.equal(calls[0].command.input.IfMatch,'"fixture"');
});
test('invalid key and ETag reject before any SDK request',async()=>{
 const {r2,calls}=fixture();
 await assert.rejects(r2.headObject({kind:'images',key:'../outside'}));
 await assert.rejects(r2.getObject({kind:'images',key,ifMatch:'bad\nvalue'}));
 assert.equal(calls.length,0);
});
