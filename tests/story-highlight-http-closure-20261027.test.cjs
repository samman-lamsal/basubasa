'use strict';
// Actual Express/HTTP router checks with synthetic, fail-closed I/O. No PG, R2,
// external network, migration, or production operations. Not database acceptance.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');
const crypto = require('node:crypto');
const {createRequire} = require('node:module');
const root = path.resolve(__dirname, '..');
const routePath = path.join(root, 'backend/routes/stories.js');
const express = createRequire(routePath)('express');
const actorId = '10000000-0000-4000-8000-000000000001';
const mediaId = '20000000-0000-4000-8000-000000000002';
const storyId = '30000000-0000-4000-8000-000000000003';
const highlightId = '40000000-0000-4000-8000-000000000004';
const forbidden = () => { throw Error('Unexpected real I/O in synthetic HTTP test'); };
const mkKey = () => {
  const ms = Date.now().toString(16).padStart(12,'0');
  return `${ms.slice(0,8)}-${ms.slice(8)}-7000-8000-${crypto.randomBytes(6).toString('hex')}`;
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function actualPrepare() {
  const m={exports:{}};
  vm.runInNewContext(fs.readFileSync(path.join(root,'backend/services/createRequestTransaction.js'),'utf8'), {
    module:m,
    require(name) {
      if(name==='node:crypto') return crypto;
      if(name==='./accountWriterTransaction') return forbidden;
      throw Error('Unexpected create helper dependency '+name);
    }
  }, {filename:'backend/services/createRequestTransaction.js'});
  return m.exports;
}

async function fixture(settings, check) {
  const state={actor:{id:actorId,accountType:'normal',sessionId:storyId,authVersion:2},
    databaseCalls:[], mutationCalls:0, receipts:new Map(), activeStories:0,
    highlights:0, mediaApproved:true, deniedAtWrite:false, ...settings};
  const original = actualPrepare();
  const client = {async query(sql,values){
    state.databaseCalls.push({sql,values});
    if(sql.includes('COUNT(*)::int') && sql.includes('public.stories'))return {rowCount:1,rows:[{n:state.activeStories}]};
    if(sql.includes('COUNT(*)::int') && sql.includes('public.story_highlights'))return {rowCount:1,rows:[{n:state.highlights}]};
    if(sql.includes('STORY_MEDIA_APPROVED_QUERY'))return {rowCount:state.mediaApproved?1:0,rows:state.mediaApproved?[{id:mediaId}]:[]};
    if(sql.startsWith('SELECT id FROM public.accounts'))return {rowCount:1,rows:[{id:actorId}]};
    if(sql.includes('INSERT INTO public.stories('))return {rowCount:1,rows:[{
      id:storyId,account_id:actorId,media_id:mediaId,caption:values[2],
      created_at:'2026-10-27T12:00:00Z',expires_at:'2026-10-28T12:00:00Z',duration_ms:null
    }]};
    if(sql.includes('INSERT INTO public.story_highlights('))return {rowCount:1,rows:[{
      id:highlightId,account_id:actorId,title:values[1],
      created_at:'2026-10-27T12:00:00Z',updated_at:'2026-10-27T12:00:00Z'
    }]};
    throw Error('Unmocked SQL: '+sql.slice(0,130));
  }};
  const createRequest={
    prepare:original.prepare,
    respondError:original.respondError,
    async run(_pool,accountIds,work,auth,receipt){
      assert.equal(accountIds[0],actorId);
      assert.equal(auth.user.id,actorId);
      if(state.deniedAtWrite)throw Object.assign(Error('synthetic session revocation'),{code:'SOCIAL_AUTHORIZATION_DENIED'});
      const k=auth.user.id+':'+receipt.key;
      const prior=state.receipts.get(k);
      if(prior){
        if(prior.operation!==receipt.operation || prior.payloadHash!==receipt.payloadHash)
          throw Object.assign(Error('conflict'),{code:'CREATE_KEY_CONFLICT',status:409,createRequestError:true});
        return {success:true,replayed:true,receipt:{status:'committed',resourceId:prior.id}};
      }
      state.mutationCalls++;
      const payload=await work(client);
      const entry=payload[receipt.operation==='story_create'?'story':'highlight'];
      assert(UUID.test(entry.id));
      state.receipts.set(k,{operation:receipt.operation,payloadHash:receipt.payloadHash,id:entry.id});
      return payload;
    }
  };
  const auth=(req,res,next)=>state.actor?(req.user=state.actor,next()):res.status(401).json({success:false,error:'Unauthorized'});
  const restricted=(req,res,next)=>state.restricted?res.status(403).json({success:false,error:'Restricted'}):next();
  const requires = {
    express, '../db':{query:forbidden,connect:forbidden},
    '../services/createRequestTransaction':createRequest,
    '../services/accountWriterTransaction':forbidden,
    '../middleware/auth':auth,
    '../middleware/requireUnrestricted':restricted,
    '../services/storyLifecycleWriter':{isEnabled:()=>false,execute:forbidden,respond:forbidden},
    '../services/r2Storage':{getObject:forbidden},
    '../services/privateR2Range':{InvalidMediaRange:class InvalidMediaRange extends Error {}},
    '../services/verifiedStoryMedia':{serveVerifiedStoryMedia:forbidden},
    '../services/safeErrorLog':{logError:()=>{}},
    '../services/storyAccess':{
      UUID,visibleStory:forbidden,visibleHighlightStory:forbidden,listVisibleStories:forbidden,
      listVisibleHighlightStories:forbidden,attachableMediaSQL:'STORY_MEDIA_APPROVED_QUERY',
      attachableApprovedVideoSQL:'FORBIDDEN_VIDEO_QUERY',VIDEO_PUBLISH:false
    },
    '../services/highlightAccess':{visibleHighlight:forbidden,listVisibleHighlights:forbidden}
  };
  const app=express();app.use(express.json({limit:'12kb'}));
  for(const type of ['stories','highlights']){
    const full=path.join(root,`backend/routes/${type}.js`);
    const mod={exports:{}};
    vm.runInNewContext(fs.readFileSync(full,'utf8'),{
      module:mod, Buffer,URL,console,
      process:{env:{BASUBASA_STORIES_ENABLED:state.storiesEnabled?'1':'0',
        BASUBASA_HIGHLIGHTS_ENABLED:state.highlightsEnabled?'1':'0',
        BASUBASA_STORY_AUTO_CLEAR_IMAGES:'0'}},
      require(name){if(!Object.hasOwn(requires,name))throw Error('Unexpected route dependency '+name);return requires[name];}
    },{filename:full});
    app.use('/api/'+type,mod.exports);
  }
  // Listen on loopback ephemeral port; never expose the service externally.
  const server=http.createServer(app);
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  const call=(url,{method='GET',body,headers={}}={})=>new Promise((resolve,reject)=>{
    const req=http.request({host:'127.0.0.1',port:server.address().port,path:url,method,agent:false,
      headers:{'Content-Type':'application/json',...(body?{'Content-Length':Buffer.byteLength(JSON.stringify(body))}:{}),...headers}},res=>{
      let text='';res.setEncoding('utf8');res.on('data',chunk=>text+=chunk);
      res.on('end',()=>{
        let json=null;try{json=JSON.parse(text);}catch{}
        resolve({status:res.statusCode,headers:res.headers,json,text});
      });
    });
    req.on('error',reject);req.setTimeout(2500,()=>req.destroy(Error('Local HTTP test timed out')));
    req.end(body===undefined?undefined:JSON.stringify(body));
  });
  try{await check(state,call);}finally{await new Promise(resolve=>server.close(resolve));}
}

// Both dark-launch switches are intentionally DISABLED in actual production.
// Enabling them below changes only the isolated VM's process.env.
test('Story and Highlight switches deny HTTP delivery before authentication or storage access',()=>fixture({},async(s,call)=>{
  s.actor=null;
  for(const url of ['/api/stories','/api/stories/'+storyId,'/api/highlights','/api/highlights/'+highlightId]){
    const r=await call(url);assert.equal(r.status,404);
    assert.match(r.headers['cache-control'],/no-store/);
    assert.equal(r.headers['x-content-type-options'],'nosniff');
  }
  assert.equal(s.databaseCalls.length,0);
}));
test('Highlights cannot be enabled by Highlights flag alone',()=>fixture({highlightsEnabled:true},async(s,call)=>{
  assert.equal((await call('/api/highlights')).status,404);assert.equal(s.databaseCalls.length,0);
}));
test('Enabled Story and Highlight routes reject unauthenticated HTTP requests',()=>fixture({storiesEnabled:true,highlightsEnabled:true,actor:null},async(s,call)=>{
  for(const url of ['/api/stories','/api/highlights'])assert.equal((await call(url)).status,401);
  assert.equal(s.databaseCalls.length,0);
}));
test('Anonymous accounts are excluded from enabled Story/Highlight routes',()=>fixture({storiesEnabled:true,highlightsEnabled:true,
  actor:{id:actorId,accountType:'anonymous'}},async(s,call)=>{
  for(const url of ['/api/stories','/api/highlights'])assert.equal((await call(url)).status,403);
  assert.equal(s.databaseCalls.length,0);
}));
test('Invalid Story fields fail before receipt claims and database access',()=>fixture({storiesEnabled:true},async(s,call)=>{
  for(const body of [{mediaId:'bad'},{mediaId,caption:'x'.repeat(501)},{mediaId,extra:'ignored'}]){
    const r=await call('/api/stories',{method:'POST',body});assert([400,422].includes(r.status));
  }
  assert.equal(s.mutationCalls,0);assert.equal(s.databaseCalls.length,0);
}));
test('Invalid Highlight titles fail before receipt claims and database access',()=>fixture({storiesEnabled:true,highlightsEnabled:true},async(s,call)=>{
  for(const title of ['', '\n', 'x'.repeat(61),123])assert.equal((await call('/api/highlights',{method:'POST',body:{title}})).status,400);
  assert.equal(s.mutationCalls,0);assert.equal(s.databaseCalls.length,0);
}));
test('Enabled creates require a correctly shaped UUIDv7 idempotency key',()=>fixture({storiesEnabled:true,highlightsEnabled:true},async(s,call)=>{
  for(const [url,body] of [['/api/stories',{mediaId}],['/api/highlights',{title:'My Highlights'}]]){
    const r=await call(url,{method:'POST',body});assert.equal(r.status,400);assert.equal(r.json.code,'CREATE_KEY_INVALID');
  }
  assert.equal(s.mutationCalls,0);assert.equal(s.databaseCalls.length,0);
}));
test('Story successful create and same-key receipt replay use HTTP 201 then 200 without private content',()=>fixture({storiesEnabled:true},async(s,call)=>{
  const opts={method:'POST',body:{mediaId,caption:'My private caption'},headers:{'Idempotency-Key':mkKey()}};
  const first=await call('/api/stories',opts);assert.equal(first.status,201);assert.equal(first.json.story.media.requiresAuth,true);
  const retry=await call('/api/stories',opts);assert.equal(retry.status,200);
  assert.deepEqual(Object.keys(retry.json).sort(),['receipt','replayed','success']);
  assert(!retry.text.includes('private caption'));assert.equal(s.mutationCalls,1);
}));
test('Highlight successful create/replay and cross-operation key conflicts are handled over HTTP',()=>fixture({storiesEnabled:true,highlightsEnabled:true},async(s,call)=>{
  const key=mkKey();
  const make={method:'POST',body:{title:'Trip'},headers:{'Idempotency-Key':key}};
  assert.equal((await call('/api/highlights',make)).status,201);
  assert.equal((await call('/api/highlights',make)).status,200);
  assert.equal((await call('/api/highlights',{...make,body:{title:'Changed'}})).status,409);
  assert.equal((await call('/api/stories',{...make,body:{mediaId}})).status,409);
  assert.equal(s.mutationCalls,1);
}));
test('Revoked session at synthetic mutation boundary cannot create Story or Highlight',()=>fixture({storiesEnabled:true,highlightsEnabled:true,deniedAtWrite:true},async(s,call)=>{
  for(const [url,body] of [['/api/stories',{mediaId}],['/api/highlights',{title:'Trip'}]]){
    const r=await call(url,{method:'POST',body,headers:{'Idempotency-Key':mkKey()}});
    assert.equal(r.status,401);assert.equal(r.json.success,false);
  }
  assert.equal(s.databaseCalls.length,0);
}));
test('Story refuses unavailable media and active Story count overflow, without creating rows',()=>fixture({storiesEnabled:true},async(s,call)=>{
  s.mediaApproved=false;
  let r=await call('/api/stories',{method:'POST',body:{mediaId},headers:{'Idempotency-Key':mkKey()}});
  assert.equal(r.status,422);
  s.mediaApproved=true;s.activeStories=10;
  r=await call('/api/stories',{method:'POST',body:{mediaId},headers:{'Idempotency-Key':mkKey()}});
  assert.equal(r.status,429);
  assert(!s.databaseCalls.some(q=>q.sql.includes('INSERT INTO public.stories(')));
}));
test('Highlights cap prevents insertion after 20 entries',()=>fixture({storiesEnabled:true,highlightsEnabled:true,highlights:20},async(s,call)=>{
  const r=await call('/api/highlights',{method:'POST',body:{title:'Trip'},headers:{'Idempotency-Key':mkKey()}});
  assert.equal(r.status,429);assert(!s.databaseCalls.some(q=>q.sql.includes('INSERT INTO public.story_highlights(')));
}));
