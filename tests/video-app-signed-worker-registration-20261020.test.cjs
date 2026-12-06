'use strict';
// App-constructor staging integration only; no database, R2 or real HTTP server.
const test=require('node:test');
const assert=require('node:assert/strict');
const {createApp}=require('../backend/app');
const {createSignedVideoHttpAssembly,isSignedVideoHttpAssembly}=require(
 '../review_proposals/r2VideoSignedHttpAttachmentAssembly_REVIEW_ONLY.cjs');
function fixture(environment='test',worker){
 const app={locals:{},set(){},disable(){},use(){},get(){}};
 const express=()=>app;express.json=()=>()=>{};
 const pass=()=>()=>{};
 const options={environment,express,helmet:pass,cors:pass,rateLimit:pass,
  pool:{query(){throw Error('No database needed');}},
  loadRoute:name=>name==='storyReports'?{publicRouter:{},moderatorRouter:{}}:{}};
 if(worker!==undefined) options.signedVideoAssembly=worker;
 return {app,options};
}
function issued(){
 const pool=()=>({query:async()=>({rowCount:1,rows:[{name:'scratch'}]}),
  connect:async()=>({query:async()=>({}),release(){}})});
 return createSignedVideoHttpAssembly({webPool:pool(),journalLoginPool:pool(),
   storyCommitPool:pool(),reelCommitPool:pool(),
   r2:{uploadBuffer:async()=>{},headObject:async()=>{},getObject:async()=>{}},
   signingKey:'af'.repeat(32)});
}
test('no worker registered by default even if an attacker sets feature flags',()=>{
 const key='BASUBASA_ATTESTED_REEL_WRITERS',old=process.env[key];
 try{process.env[key]='enabled';const f=fixture('test');createApp(f.options);
  assert.equal(Object.prototype.hasOwnProperty.call(f.app.locals,'basubasaSignedVideoAssembly'),false);
 }finally{if(old===undefined)delete process.env[key];else process.env[key]=old;}
});
test('rejects structurally forged, frozen, or journal-only capabilities before routes mount',()=>{
 for(const worker of [Object.freeze({attachStory(){},attachReel(){}}),
   Object.freeze({attachStory(){},attachReel(){},isReady:true}),null]){
   const f=fixture('test',worker);
   assert.throws(()=>createApp(f.options),/Source-issued signed video assembly required/);
 }
});
test('a source-issued signed assembly is registered only in staging/test with immutable binding',()=>{
 const worker=issued();assert.equal(isSignedVideoHttpAssembly(worker),true);
 for(const env of ['test','staging']){
   const f=fixture(env,worker);
   assert.strictEqual(createApp(f.options),f.app);
   const d=Object.getOwnPropertyDescriptor(f.app.locals,'basubasaSignedVideoAssembly');
   assert.strictEqual(d.value,worker);assert.equal(d.configurable,false);
   assert.equal(d.writable,false);assert.equal(d.enumerable,false);
   assert.throws(()=>{f.app.locals.basubasaSignedVideoAssembly={};},TypeError);
 }
});
test('production and development reject even genuinely issued source capabilities',()=>{
 const worker=issued();
 for(const env of ['production','development']){
   const f=fixture(env,worker);
   assert.throws(()=>createApp(f.options),/not authorized for this environment/);
   assert.equal(Object.hasOwn(f.app.locals,'basubasaSignedVideoAssembly'),false);
 }
});
test('cannot overwrite an existing app locals injection',()=>{
 const worker=issued(),f=fixture('staging',worker);
 Object.defineProperty(f.app.locals,'basubasaSignedVideoAssembly',{value:{}});
 assert.throws(()=>createApp(f.options),/Invalid application locals/);
});
test('signing registration does not alter permanently disabled route source latches',()=>{
 const reel=require('../backend/services/r2AttestedReelRouteReview');
 const story=require('../backend/services/r2AttestedStoryVideoRouteReview');
 const owner='729f8579-7667-47b7-9cb7-842995ed8d62';
 assert.equal(reel.isEnabledFor({cloudFirst:true,accountId:owner,accountType:'normal'}),false);
 assert.equal(story.isEnabledFor({cloudFirst:true,accountId:owner,accountType:'normal'}),false);
});
