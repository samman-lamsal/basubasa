'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {createRequire}=require('node:module');
const {Readable}=require('node:stream');
const crypto=require('node:crypto');
const {performance}=require('node:perf_hooks');
const delayEventLoop=()=>{const until=performance.now()+30;while(performance.now()<until){}};
const file=path.resolve(__dirname,'../backend/services/verifiedPublicR2Image.js');
const localRequire=createRequire(file);
const {boundedR2ReviewRead,MAX_REVIEW_READ_MS}=localRequire('./boundedR2ReviewRead');
const mod={exports:{}};
// Execute actual source and actual deadline helper, shortening only its clock
// budget. No database, SDK, credentials, server, or network is loaded.
vm.runInNewContext(fs.readFileSync(file,'utf8'),{module:mod,exports:mod.exports,Buffer,
 require(name){return name==='./boundedR2ReviewRead'?{boundedR2ReviewRead:(port,work,timeout)=>{
  assert.equal(timeout,undefined);assert.equal(MAX_REVIEW_READ_MS,15000);
  return boundedR2ReviewRead(port,work,10);
 }}:localRequire(name);}}, {filename:file});
const bytes=Buffer.from('synthetic image');
const media={id:'ba74af76-e22c-46ab-8d92-bdc86b6fcb3e',
 object_key:'posts/images/ba74af76-e22c-46ab-8d92-bdc86b6fcb3e.webp',purpose:'post',
 media_type:'image',mime_type:'image/webp',size_bytes:bytes.length,
 image_scan_sha256:crypto.createHash('sha256').update(bytes).digest('hex')};
const head={ETag:'"fixture"',ContentType:'image/webp',ContentLength:bytes.length};
const binding=localRequire('./publicR2KeyBinding').publicR2KeyBinding(media);
const read=getObject=>mod.exports.getVerifiedPublicImage({media,binding,head,r2:{getObject}});
const denied=e=>e.code==='PUBLIC_IMAGE_BYTES_UNAVAILABLE'&&e.message==='Approved public image bytes unavailable';

test('public GET deadline cancels a stalled request without returning bytes',async()=>{
 let signal;
 await assert.rejects(read(({abortSignal,ifMatch})=>{signal=abortSignal;assert.equal(ifMatch,head.ETag);return new Promise(()=>{});}),denied);
 assert.equal(signal.aborted,true);
});
test('public body deadline destroys a stalled stream',async()=>{
 const body=new Readable({read(){}});let signal;
 await assert.rejects(read(async({abortSignal})=>{signal=abortSignal;return {...head,Body:body};}),denied);
 assert.equal(body.destroyed,true);assert.equal(signal.aborted,true);
});
test('late GET after timeout is closed and cannot resurrect delivery',async()=>{
 let resolve;const body=Readable.from([bytes]);
 await assert.rejects(read(()=>new Promise(r=>{resolve=r;})),denied);
 resolve({...head,Body:body});await new Promise(r=>setImmediate(r));
 assert.equal(body.destroyed,true);
});
test('valid read still verifies bytes and cancels remaining storage work',async()=>{
 let signal;const body=Readable.from([bytes]);
 assert.deepEqual(await read(async({abortSignal})=>{signal=abortSignal;return {...head,Body:body};}),bytes);
 assert.equal(signal.aborted,true);assert.equal(body.destroyed,true);
});

test('matching public GET received after elapsed deadline never returns bytes',async()=>{
 const body=Readable.from([bytes]);let signal;
 await assert.rejects(read(async({abortSignal})=>{
  signal=abortSignal;delayEventLoop();return {...head,Body:body};
 }),denied);
 assert.equal(signal.aborted,true);assert.equal(body.destroyed,true);
});

test('matching digest after body processing delays the event loop cannot become delivery success',async()=>{
 let signal;
 const body={destroyed:false,destroy(){this.destroyed=true;},async *[Symbol.asyncIterator](){delayEventLoop();yield bytes;}};
 await assert.rejects(read(async({abortSignal})=>{signal=abortSignal;return {...head,Body:body};}),denied);
 assert.equal(signal.aborted,true);assert.equal(body.destroyed,true);
});
