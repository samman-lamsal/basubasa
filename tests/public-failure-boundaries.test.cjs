'use strict';
const test=require('node:test');const assert=require('node:assert/strict');
const fs=require('node:fs');const path=require('node:path');const vm=require('node:vm');
const failure=require('../backend/services/publicFailure');
const {resolvePostOptions}=require('../backend/services/postOptions');
const PRIVATE='SYNTHETIC_PRIVATE_PATH_TOKEN_SQL';
function response(){return {status(code){this.code=code;return this;},json(body){this.body=body;return this;}};}
for(const name of ['postOptionsMessage','postMediaMessage','imageUploadMessage','gifFailure'])
 test(`${name} rejects arbitrary private text and hostile accessors`,()=>{
  let calls=0;
  for(const error of [Error(PRIVATE),{get message(){calls++;throw Error(PRIVATE);},get statusCode(){calls++;throw Error(PRIVATE);}},
    new Proxy({}, {getOwnPropertyDescriptor(){throw Error(PRIVATE);}})]){
   assert.ok(!JSON.stringify(failure[name](error)).includes(PRIVATE));
  }
  assert.equal(calls,0);
 });
test('all existing post option validation messages remain public',()=>{
 for(const [body,type] of [[null,'normal'],[{postingMode:'bad'},'normal'],[{},'bad'],[{postingMode:'normal'},'anonymous'],[{lifetime:'bad'},'normal']]){
  let error;try{resolvePostOptions(body,type);}catch(e){error=e;}
  assert.ok(error);assert.equal(failure.postOptionsMessage(error),error.message);
 }
});
test('post media identity failures use fixed messages, never exception text',()=>{
 assert.equal(failure.postMediaMessage({code:'POST_MEDIA_IDENTITY_CONFLICT',message:PRIVATE}),'Use a fresh upload for this post identity');
 assert.equal(failure.postMediaMessage({code:'POST_MEDIA_UNAVAILABLE',message:PRIVATE}),'Media unavailable');
});
function uploadHandler(name){
 const source=fs.readFileSync(path.join(__dirname,'../backend/routes/'+name+'.js'),'utf8');
 const start=source.lastIndexOf('router.use(');assert.ok(start>0);
 const end=source.indexOf('module.exports = router;',start);assert.ok(end>start);
 let handler;const actions=[];class MulterError extends Error{}
 vm.runInNewContext(source.slice(start,end),{router:{use(fn){handler=fn;}},multer:{MulterError},
  imageUploadMessage:failure.imageUploadMessage,
  releaseReelProcessor(){actions.push('release');},async safeUnlink(value){assert.equal(value,'synthetic-temp');actions.push('unlink');}});
 return {handler,actions,MulterError};
}
for(const name of ['media','reels']){
 test(`${name} actual error handler hides filesystem/provider details`,async()=>{
  const f=uploadHandler(name),res=response();await f.handler(Error(PRIVATE),{file:{path:'synthetic-temp'}},res,()=>assert.fail());
  assert.equal(res.code,400);assert.ok(!JSON.stringify(res.body).includes(PRIVATE));
  if(name==='reels')assert.deepEqual(f.actions,['release','unlink']);
 });
 test(`${name} actual handler preserves upload-size 413`,async()=>{
  const f=uploadHandler(name),res=response();const error=Object.assign(new f.MulterError(PRIVATE),{code:'LIMIT_FILE_SIZE'});
  await f.handler(error,{path:'/avatar'},res,()=>assert.fail());assert.equal(res.code,413);
  assert.ok(!JSON.stringify(res.body).includes(PRIVATE));
 });
}
test('image type validation remains useful and exact',()=>{
 assert.equal(failure.imageUploadMessage(Error('Only JPEG, PNG and WebP images are allowed')),'Only JPEG, PNG and WebP images are allowed');
});
for(const search of [false,true])test(`actual GIF ${search?'search':'trending'} handler sanitizes provider errors/status`,async()=>{
 const route=search?'search':'trending';
 const source=fs.readFileSync(path.join(__dirname,'../backend/routes/reels.js'),'utf8').replace(/\r\n/g,'\n');
 const start=source.indexOf('router.get(\n    "/klipy/gifs/'+route+'"');assert.ok(start>0);
 const end=source.indexOf('\n/*',start);assert.ok(end>start);
 for(const statusCode of [503,502,200,999,'503']){
  let handler;
  vm.runInNewContext(source.slice(start,end),{router:{get(_path,...handlers){handler=handlers.at(-1);}},requireAuth(){},
   klipyInteger:(_value,fallback)=>fallback,fetchKlipyJson:async()=>{throw Object.assign(Error(PRIVATE),{statusCode});},
   publicKlipyCatalog(){assert.fail('Unexpected success');},logError(){},gifFailure:failure.gifFailure});
  const res=response();await handler({query:{q:'synthetic'}},res);
  assert.equal(res.code,statusCode===503?503:502);assert.ok(!JSON.stringify(res.body).includes(PRIVATE));
 }
});
test('Post routes use fixed response helpers at all three prior exception-text sites',()=>{
 const source=fs.readFileSync(path.join(__dirname,'../backend/routes/posts.js'),'utf8');
 assert.doesNotMatch(source,/error:\s*error\.message/);
 assert.equal((source.match(/error: postOptionsMessage\(error\)/g)||[]).length,1);
 assert.equal((source.match(/error: postMediaMessage\(error\)/g)||[]).length,2);
});
test('upload warning paths no longer print arbitrary exception codes or names',()=>{
 for(const name of ['media','storyVideoUploads']){
  const source=fs.readFileSync(path.join(__dirname,'../backend/routes/'+name+'.js'),'utf8');
  assert.doesNotMatch(source,/console\.warn\([^\n]*(?:error|recoveryError)\.(?:code|name|message)/);
 }
});
