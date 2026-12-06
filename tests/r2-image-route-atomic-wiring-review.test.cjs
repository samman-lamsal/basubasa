'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {createImageUploadCutoverAssembly,isImageUploadCutoverAssembly}=require('../review_proposals/r2ImageUploadCutoverAssembly_REVIEW_ONLY.cjs');
const {requireImageReviewCutover}=require('../backend/services/r2ImageReviewCutoverBinding.js');
const route=require('../backend/services/r2AttestedImageRouteReview.js');
const base=path.resolve(__dirname,'..');
const sampleR2={uploadBuffer(){},headObject(){},getObject(){}};
const web={query(){throw Error('no DB in assembly creation');},connect(){throw Error('no connect')}}, login={connect(){throw Error('no connect')}};
const make=()=>createImageUploadCutoverAssembly({webPool:web,loginPool:login,r2:sampleR2,signingKey:'b'.repeat(64)});
test('opaque assembly binding refuses absent or forged dependencies',()=>{
  for(const req of [null,{}, {app:{locals:{}}}, {app:{locals:{basubasaImageCutoverAssembly:{imageLimiter(){},avatarLimiter(){},attachPrivate(){}}}}}]){
    assert.throws(()=>requireImageReviewCutover(req),{code:'R2_IMAGE_CUTOVER_NOT_ACCEPTED'});
  }
});
test('binding requires exact frozen assembled instance, not spread copy',()=>{
 const assembly=make();
 assert.equal(Object.isFrozen(assembly),true);
 assert.equal(isImageUploadCutoverAssembly(assembly),true);
 assert.equal(isImageUploadCutoverAssembly({...assembly}),false);
 assert.equal(requireImageReviewCutover({app:{locals:{basubasaImageCutoverAssembly:assembly}}}),assembly);
 assert.throws(()=>requireImageReviewCutover({app:{locals:{basubasaImageCutoverAssembly:{...assembly}}}}),{code:'R2_IMAGE_CUTOVER_NOT_ACCEPTED'});
});
test('source release latch cannot be opened through process environment',()=>{
 const before=process.env.BASUBASA_ATTESTED_IMAGE_WRITERS;
 try{process.env.BASUBASA_ATTESTED_IMAGE_WRITERS='enabled'; assert.equal(route.isEnabledFor({cloudFirst:true,accountId:'a',accountType:'normal'}),false);}
 finally{if(before===undefined)delete process.env.BASUBASA_ATTESTED_IMAGE_WRITERS;else process.env.BASUBASA_ATTESTED_IMAGE_WRITERS=before;}
});
test('actual image and avatar branches consume only server principal through branded assembly',()=>{
 const src=fs.readFileSync(path.join(base,'backend/routes/media.js'),'utf8');
 assert.equal((src.match(/media = await assembly\.attachPrivate\(/g)||[]).length,2);
 assert.equal((src.match(/const assembly = requireImageReviewCutover\(req\)/g)||[]).length,2);
 // Exactly the authenticated server principal, now also bound to the session (formatting-tolerant).
 assert.equal((src.match(/principal:\s*\{\s*id:\s*req\.user\.id,\s*accountType:\s*req\.user\.accountType,\s*authVersion:\s*req\.user\.authVersion,\s*sessionId:\s*req\.user\.sessionId\s*\}/g)||[]).length,2);
 assert.doesNotMatch(src,/workerBoundary: undefined/);
 assert.doesNotMatch(src,/new\s+Pool\s*\(/);
 assert.doesNotMatch(src,/\.env\.r2|R2_SECRET_ACCESS_KEY/);
});
test('quota bridge selects reviewed image and avatar limiters before multipart',()=>{
 const src=fs.readFileSync(path.join(base,'backend/routes/media.js'),'utf8');
 assert.match(src,/gatedImageUploadLimiter\("image"\),\s*upload\.single\("image"\)/);
 assert.match(src,/gatedImageUploadLimiter\("avatar"\),\s*avatarUpload\.single\("avatar"\)/);
 assert.match(src,/assembly\.imageLimiter : assembly\.avatarLimiter/);
 assert.match(src,/return legacy\(req, res, next\)/);
 assert.match(src,/return res\.status\(503\)\.json/);
});
test('production composition root does not install reviewed assembly',()=>{
 for(const n of ['backend/server.js','backend/middleware/accountUploadLimiter.js']) {
   const src=fs.readFileSync(path.join(base,n),'utf8');
   assert.doesNotMatch(src,/basubasaImageCutoverAssembly|r2ImageReviewCutoverBinding/);
 }
 const src=fs.readFileSync(path.join(base,'backend/services/r2ImageReviewCutoverBinding.js'),'utf8');
 assert.doesNotMatch(src,/new Pool|createDedicatedImageLoginBoundary|deleteObject|\.env/);
});
const vm=require('node:vm');
function evaluateRealLimiterGate({enabled,hasAssembly=true,limitResponse='next'}={}){
 const source=fs.readFileSync(path.join(base,'backend/routes/media.js'),'utf8');
 const begin=source.indexOf('function gatedImageUploadLimiter(kind) {');
 const end=source.indexOf('// POST /api/media/image',begin);
 assert.ok(begin!==-1 && end>begin);
 const calls=[];
 const context={
   limitAccountUpload(kind){return (_req,_res,next)=>{calls.push('legacy:'+kind);return next();};},
   attestedImageRoute:{isEnabledFor(){return enabled;}},
   requireImageReviewCutover(){calls.push('check-brand');if(!hasAssembly)throw Error('not installed');
       return {imageLimiter:async (_req,res,next)=>{calls.push('review:image');return limitResponse==='next'?next():res.status(429).json({success:false});},
               avatarLimiter:async (_req,res,next)=>{calls.push('review:avatar');return limitResponse==='next'?next():res.status(429).json({success:false});}};}
 };
 const make=vm.runInNewContext(source.slice(begin,end)+'\n gatedImageUploadLimiter',context);
 return {make,calls};
}
function fakeHttp(){return {statusCode:200,headers:{},set(k,v){this.headers[k]=v;return this;},status(c){this.statusCode=c;return this;},json(o){this.body=o;return this;}};}
test('real quota gate keeps current legacy path untouched while hard latch closed',async()=>{
 const h=evaluateRealLimiterGate({enabled:false});const req={user:{id:'fixed-owner'}};
 let reached=0;await h.make('image')(req,fakeHttp(),()=>reached++);
 assert.equal(reached,1);assert.deepEqual(h.calls,['legacy:image']);
});
test('review quota gate refuses missing composition before any legacy fallback',async()=>{
 const h=evaluateRealLimiterGate({enabled:true,hasAssembly:false});const res=fakeHttp();
 await h.make('avatar')({user:{id:'ea68332f-73cc-4a13-8ab9-7a949294c315',accountType:'normal',sessionId:'1d9fa9af-32f6-40f7-94d0-21f1ed19f0cb',authVersion:3}},res,()=>assert.fail('must not advance'));
 assert.equal(res.statusCode,503);assert.equal(res.headers['Cache-Control'],'no-store');
 assert.deepEqual(h.calls,['check-brand']);
});
test('review quota gate selects distinct reviewed quota functions and never legacy DML',async()=>{
 const h=evaluateRealLimiterGate({enabled:true,limitResponse:'denied'});
 for(const kind of ['image','avatar']){
  const res=fakeHttp();await h.make(kind)({user:{id:'ea68332f-73cc-4a13-8ab9-7a949294c315',accountType:'normal',sessionId:'1d9fa9af-32f6-40f7-94d0-21f1ed19f0cb',authVersion:3}},res,()=>assert.fail('must not advance'));
  assert.equal(res.statusCode,429);
 }
 assert.deepEqual(h.calls,['check-brand','review:image','check-brand','review:avatar']);
});

test('review quota rejects anonymous avatar and invalid session before quota or multipart',async()=>{
 const h=evaluateRealLimiterGate({enabled:true});
 for(const user of [
   {id:'ea68332f-73cc-4a13-8ab9-7a949294c315',accountType:'anonymous',sessionId:'1d9fa9af-32f6-40f7-94d0-21f1ed19f0cb',authVersion:3},
   {id:'ea68332f-73cc-4a13-8ab9-7a949294c315',accountType:'normal',sessionId:'missing',authVersion:3},
   {id:'ea68332f-73cc-4a13-8ab9-7a949294c315',accountType:'normal',sessionId:'1d9fa9af-32f6-40f7-94d0-21f1ed19f0cb',authVersion:-1}
 ]) {
   const res=fakeHttp();await h.make(user.accountType==='anonymous'?'avatar':'image')({user},res,()=>assert.fail('must not proceed'));
   assert.equal(res.statusCode,user.accountType==='anonymous'?403:401);
   assert.equal(res.headers['Cache-Control'],'no-store');
 }
 assert.deepEqual(h.calls,[]);
});
