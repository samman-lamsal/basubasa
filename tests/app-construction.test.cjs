'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {createApp}=require('../backend/app');
function fixture(environment='production'){
 const events=[],limits=[],loaded=[];
 const app={set:(...args)=>events.push(['set',...args]),disable:(...args)=>events.push(['disable',...args]),
  use:(...args)=>events.push(['use',...args]),get:(...args)=>events.push(['get',...args])};
 const express=()=>app;express.json=options=>({kind:'json',options});
 const loadRoute=name=>{loaded.push(name);return name==='storyReports'?
  {publicRouter:{route:'storyReports.public'},moderatorRouter:{route:'storyReports.moderator'}}:{route:name};};
 const args={pool:{async query(sql){assert.equal(sql,'SELECT 1');return {rowCount:1};}},
  express,loadRoute,helmet:()=>({kind:'helmet'}),cors:options=>({kind:'cors',options}),
  rateLimit:options=>{limits.push(options);return {kind:'limit',options};},environment};
 return {args,app,events,limits,loaded};
}
test('bootstrap import does not load configuration database or start a server',()=>{
 const source=fs.readFileSync(path.join(__dirname,'../backend/server.js'),'utf8');
 const module={exports:{}};const imports=[];
 function requireMock(name){imports.push(name);assert.equal(name,'./app');return {createApp};}
 requireMock.main={};
 vm.runInNewContext(source,{module,exports:module.exports,require:requireMock});
 assert.deepEqual(imports,['./app']);assert.equal(typeof module.exports.start,'function');
});
test('construction requires a database interface before importing optional dependencies',()=>{
 assert.throws(()=>createApp(),/Database query/);
});
test('complete route mount order is preserved',()=>{
 const f=fixture();assert.strictEqual(createApp(f.args),f.app);
 const mounts=f.events.filter(x=>x[0]==='use' && x[2]?.route).map(x=>[x[1],x[2].route]);
 assert.deepEqual(mounts,[
 ['/api/auth','auth'],['/api/account-settings','accountSettings'],['/api/account-settings/email/change','emailChange'],
 ['/api/posts','posts'],['/api/comments','comments'],['/api/reactions','reactions'],['/api/follows','follows'],
 ['/api/profiles','profiles'],['/api/reports','reports'],['/api/blocks','blocks'],['/api/saved','saved'],
 ['/api/notifications','notifications'],['/api/search','search'],['/api/media','media'],['/api/media','localMediaAuth'],
 ['/api/media-review','mediaReview'],['/api/media-review','mediaReviewQueue'],['/api/reel-audio','reelAudioRights'],
 ['/api/reels','reels'],['/api/music','music'],['/api/stories/video','storyVideoUploads'],['/api/stories','stories'],
 ['/api/highlights','highlights'],['/api/reports/stories','storyReports.public'],
 ['/api/moderation/story-reports','storyReports.moderator'],['/api/copyright','copyright'],['/api/moderation','moderation'],['/api/privacy','privacy'],['/api/ad-safety','adSafety']]);
});
test('production limits remain active and precede parser; test bypass stays explicit',()=>{
 const f=fixture();createApp(f.args);
 assert.deepEqual(f.limits.map(x=>x.limit),[300,10,8,5]);
 assert.ok(f.limits.every(x=>x.skip()===false));
 const parser=f.events.findIndex(x=>x[1]?.kind==='json');
 for(let i=0;i<f.events.length;i++)if(f.events[i][2]?.kind==='limit')assert.ok(i<parser);
 assert.equal(f.events[parser][1].options.limit,'1mb');
 const t=fixture('test');createApp(t.args);assert.ok(t.limits.every(x=>x.skip()===true));
});
test('CORS preflight headers and origin decisions remain unchanged',()=>{
 const f=fixture();createApp(f.args);const c=f.events.find(x=>x[1]?.kind==='cors')[1].options;
 assert.deepEqual(c.allowedHeaders,['Content-Type','Authorization','Idempotency-Key']);
 for(const origin of [undefined,'https://basubasa.com']){
  let result;c.origin(origin,(error,allowed)=>{assert.equal(error,null);result=allowed;});assert.equal(result,true);
 }
 let error;c.origin('https://untrusted.invalid',e=>{error=e;});
 assert.equal(error.status,403);assert.equal(error.code,'CORS_ORIGIN_DENIED');
});
test('localhost browser origins are denied in production/staging and allowed only for development/test',()=>{
 for(const environment of ['production','staging','development','test']){
  const f=fixture(environment);createApp(f.args);const c=f.events.find(x=>x[1]?.kind==='cors')[1].options;
  for(const origin of ['http://localhost:3000','http://127.0.0.1:3000']){
   c.origin(origin,(error,allowed)=>{
    if(['production','staging'].includes(environment)){assert.equal(error.status,403);assert.equal(allowed,undefined);}
    else {assert.equal(error,null);assert.equal(allowed,true);}
   });
  }
 }
});
test('health query uses the supplied client and no server startup occurs',async()=>{
 const f=fixture();createApp(f.args);const handler=f.events.find(x=>x[0]==='get' && x[1]==='/api/health')[2];
 const res={json(value){this.body=value;return this;}};await handler({},res);
 assert.deepEqual(res.body,{success:true,service:'socialapp-api',database:'ok'});
});
