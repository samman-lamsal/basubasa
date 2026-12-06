'use strict';
// Actual complete Express router; all IO boundaries are synthetic and fail on
// unexpected use. This is HTTP acceptance, NOT PostgreSQL/role acceptance.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const http = require('node:http');
const {createRequire} = require('node:module');
const root = path.resolve(__dirname, '..');
const routeRequire = createRequire(path.join(root, 'backend/routes/reels.js'));
const express = routeRequire('express');
const policy = require('../backend/services/reelReadPolicy');
const cursorGuard = require('../backend/middleware/boundedFeedCursor');
const source = fs.readFileSync(path.join(root, 'backend/routes/reels.js'), 'utf8');
const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const owner = id(100), alias = id(101);
const row = (n, extra={}) => ({id:id(n), account_id:owner, anonymous_alias_id:null,
  account_type:'normal', username:'synthetic-name', display_name:'Synthetic Name', avatar_url:null,
  caption:'synthetic', created_at:'2026-10-26T00:00:00.123456Z', cursor_created_at:'2026-10-26T00:00:00.123456Z',
  video_media_id:id(200+n), thumbnail_media_id:id(300+n), video_storage_provider:'r2', thumbnail_storage_provider:'r2',
  video_size_bytes:1024, thumbnail_size_bytes:100, video_mime_type:'video/mp4', thumbnail_mime_type:'image/webp',
  owner_is_private:false, ...extra});
const forbidden = () => { throw Error('Unexpected IO in offline fixture'); };
const pass = (req,res,next) => next();
test('actual Reel comment HTTP duplicates return only a receipt and never duplicate notifications',()=>fixture(async(s,request)=>{
  s.user={id:id(500),accountType:'anonymous'};s.rows=[row(1)];
  let receipt=null,comments=0,notices=0;
  s.transaction=async(sql,p)=>{
    if(sql.startsWith('INSERT INTO public.basubasa_create_requests')){
      if(receipt)return {rowCount:0,rows:[]};receipt={operation:p[2],payload_hash:p[3],result_id:null,valid:true};return {rowCount:1,rows:[{}]};
    }
    if(sql.startsWith('SELECT operation'))return {rowCount:1,rows:[receipt]};
    if(sql.startsWith('UPDATE public.basubasa_create_requests')){receipt.result_id=p[2];return {rowCount:1,rows:[{result_id:p[2]}]};}
    if(sql.includes('FOR SHARE OF r, video, thumb'))return {rowCount:1,rows:[{account_id:owner}]};
    if(sql.includes('FROM blocks'))return {rowCount:0,rows:[]};
    if(sql.includes('INSERT INTO reel_comments')){comments++;return {rowCount:1,rows:[{id:id(55),reel_id:id(1),content:'synthetic',created_at:row(1).created_at}]};}
    if(sql.includes('INSERT INTO notifications'))notices++;
    return {rowCount:1,rows:[{id:id(1),account_id:owner}]};
  };
  const k=Date.now().toString(16).padStart(12,'0').replace(/(.{8})(.{4})/,'$1-$2')+'-7000-8000-000000000001';
  const headers={'Content-Type':'application/json','Idempotency-Key':k},url='/api/reels/'+id(1)+'/comments';
  const first=await request(url,'POST',headers,{content:'synthetic'});assert.equal(first.status,201);
  const replay=await request(url,'POST',headers,{content:'synthetic'});assert.equal(replay.status,200);assert.equal(replay.body.replayed,true);
  assert.equal(comments,1);assert.equal(notices,1);assert(!replay.text.includes('anon_'));assert(!replay.text.includes(id(500)));
  assert.equal((await request(url,'POST',headers,{content:'changed'})).status,409);assert.equal(comments,1);assert.equal(notices,1);
}));
async function fixture(fn) {
  const state={rows:[],queries:[],fail:false,user:null,provider:null,providerCalls:0,transaction:null,releases:[]};
  const txModule={exports:{}},txRequire=createRequire(path.join(root,'backend/services/accountWriterTransaction.js'));
  vm.runInNewContext(fs.readFileSync(txRequire.resolve('./accountWriterTransaction'),'utf8'),{module:txModule,
    require:name=>name==='./readCapability'?{signedRead:async()=>({outcome:'ok',account:{account_type:state.user.accountType,
      auth_version:2,status:'active',email_verified_at:'synthetic'}})}:txRequire(name)});
  const pool={connect:async()=>{
    if(!state.transaction)forbidden();
    return {query:async(sql,params)=>{state.queries.push({sql,params,transaction:true});
      if(sql.includes('FOR NO KEY UPDATE'))return {rowCount:params[0].length,rows:params[0].map(id=>({id}))};
      if(sql.includes('basubasa_lock_session_for_share'))return {rowCount:1,rows:[{id:state.user.sessionId}]};
      return state.transaction(sql,params);},
      release:error=>state.releases.push(error)};
  }, query:async(sql,params)=>{
    assert.match(sql,/^\s*SELECT\b/); state.queries.push({sql,params});
    if(state.fail)throw Error('synthetic private SQL failure');
    if(state.readQuery)return state.readQuery(sql,params);
    return {rowCount:state.rows.length,rows:state.rows};
  }};
  const multer=()=>({single:()=>forbidden});multer.diskStorage=()=>({});
  const pure=new Set(['../services/postIdentity','../services/approvedAvatar','../services/reelReadPolicy','../services/feedRanking','../services/accountWriterTransaction','../services/mediaPublicUrl','../services/mediaPlaybackReference','../services/publicFailure']);
  const inert=new Set(['../services/reelMusicSelection','../services/reelMusicAudio','../services/r2FirstMedia','../services/r2AttestedReelRouteReview','../services/r2VideoHttpWorkerPortReview','../services/anonymousAlias']);
  const context={module:{exports:{}},Buffer,URL,URLSearchParams,setTimeout,clearTimeout,process:{env:{NODE_ENV:'test',KLIPY_API_KEY:'synthetic-offline-key'}},
    require(name){
      if(name==='express')return express;
      if(name==='../services/accountWriterTransaction')return txModule.exports;
      if(name==='../services/createRequestTransaction'){const m={exports:{}};vm.runInNewContext(fs.readFileSync(txRequire.resolve('./createRequestTransaction'),'utf8'),{module:m,require:n=>n==='./accountWriterTransaction'?txModule.exports:txRequire(n)});return m.exports;}
      if(name==='../services/anonymousAlias')return {getOrCreateAnonymousAlias:async()=>({id:alias,publicAlias:'anon_1234abcd'})};
      if(name==='../db')return pool;
      if(name==='multer')return multer;
      if(name==='https')return {request:forbidden,get(url,options,callback){
        if(!state.provider)forbidden();state.providerCalls++;assert.equal(url.hostname,'api.klipy.com');
        const {EventEmitter}=require('node:events'),request=new EventEmitter();
        request.setTimeout=()=>{};request.destroy=e=>request.emit('error',e);
        queueMicrotask(()=>{
          const response=new EventEmitter();response.statusCode=state.provider.status??200;response.setEncoding=()=>{};callback(response);
          if(state.provider.abort)response.emit('aborted');
          else if(state.provider.error)response.emit('error',Error('synthetic provider error'));
          else {response.emit('data',state.provider.raw??JSON.stringify(state.provider.body));response.emit('end');}
        });return request;
      }};
      if(name==='fs/promises')return new Proxy({},{get:()=>forbidden});
      if(name==='child_process')return {execFile:forbidden};
      if(['crypto','path','util'].includes(name))return require(name);
      if(pure.has(name))return routeRequire(name);
      if(inert.has(name))return {};
      if(name==='../services/r2Mirror')return forbidden;
      if(name==='../services/safeErrorLog')return {logError(){}};
      if(name==='../middleware/accountUploadLimiter')return {limitAccountUpload:()=>pass};
      if(name==='../middleware/requireUnrestricted')return pass;
      if(name==='../middleware/auth')return (req,res,next)=>state.user ?
        (req.user=state.user={sessionId:id(998),authVersion:2,...state.user},next()) : res.status(401).json({success:false});
      if(name==='../middleware/optionalAuth')return (req,res,next)=>{req.user=state.user;next();};
      throw Error('Unexpected module '+name);
    }};
  vm.runInNewContext(source,context,{filename:'backend/routes/reels.js'});
  const app=express();app.use(express.json({limit:'8kb'}));app.use(cursorGuard);app.use('/api/reels',context.module.exports);
  const notifications={...context,module:{exports:{}}};
  vm.runInNewContext(fs.readFileSync(path.join(root,'backend/routes/notifications.js'),'utf8'),notifications,{filename:'backend/routes/notifications.js'});
  app.use('/api/notifications',notifications.module.exports);
  const posts={...context,module:{exports:{}},require(name){
    if(name==='../middleware/privatePostVisibility')return {fromParam:pass};
    if(['../services/accountWriterTransaction','../services/commentV2AccountScopedGate'].includes(name))return forbidden;
    return context.require(name);
  }};
  vm.runInNewContext(fs.readFileSync(path.join(root,'backend/routes/posts.js'),'utf8'),posts,{filename:'backend/routes/posts.js'});
  app.use('/api/posts',posts.module.exports);
  const server=http.createServer(app);
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
  async function request(url,method='GET',headers={},body) {
    headers={'Idempotency-Key':Date.now().toString(16).padStart(12,'0').replace(/(.{8})(.{4})/,'$1-$2')+'-7000-8000-'+require('node:crypto').randomBytes(6).toString('hex'),...headers};
    return new Promise((resolve,reject)=>{
      const req=http.request({hostname:'127.0.0.1',port:server.address().port,path:url,method,headers,agent:false},res=>{
        let text='';res.setEncoding('utf8');res.on('data',x=>text+=x);res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,text,body:text?JSON.parse(text):null}));
      });req.on('error',reject);req.setTimeout(3000,()=>req.destroy(Error('HTTP fixture timeout')));req.end(body===undefined?undefined:JSON.stringify(body));
    });
  }
  try {await fn(state,request);} finally {await new Promise(resolve=>server.close(resolve));}
}

test('actual Reel feed preserves bounded lookahead, microsecond cursor and parameterized continuation',()=>fixture(async(s,get)=>{
  s.rows=[row(3),row(2),row(1)];
  const first=await get('/api/reels?limit=2');assert.equal(first.status,200);
  assert.deepEqual(first.body.reels.map(r=>r.id),[id(3),id(2)]);
  const cursor=first.body.pagination.nextCursor;
  assert.deepEqual(JSON.parse(Buffer.from(cursor,'base64url')),{t:row(2).cursor_created_at,id:id(2)});
  s.rows=[row(1)];const next=await get('/api/reels?limit=2&cursor='+cursor);
  assert.equal(next.body.pagination.hasMore,false);assert.deepEqual(next.body.reels.map(r=>r.id),[id(1)]);
  assert.deepEqual(Array.from(s.queries[1].params),[null,row(2).cursor_created_at,id(2),3]);
  assert.match(s.queries[0].sql,/ORDER BY\s+r.created_at DESC,\s+r.id DESC/);
  assert(s.queries[0].sql.includes(policy.eligibleReelSQL));
  assert(s.queries[0].sql.indexOf(policy.eligibleReelSQL)<s.queries[0].sql.indexOf('ORDER BY'));
}));

test('valid persisted alias never projects current normal-profile identity in feed or details',()=>fixture(async(s,get)=>{
  s.rows=[row(1,{anonymous_alias_id:alias,alias_account_id:owner,alias_context_id:id(1),public_alias:'anon_1234abcd'})];
  for(const url of ['/api/reels','/api/reels/'+id(1)]){
    const r=await get(url);assert.equal(r.status,200);
    assert.deepEqual((r.body.reel||r.body.reels[0]).author,{type:'anonymous',alias:'anon_1234abcd'});
    assert(!r.text.includes('synthetic-name'));assert(!r.text.includes('Synthetic Name'));assert(!r.text.includes(owner));
    assert.match(s.queries.at(-1).sql,/aa.account_id = r.account_id/);
    assert.match(s.queries.at(-1).sql,/aa.context_id = r.id/);
  }
}));

test('invalid or cross-account/context aliases fail closed even with inconsistent database results',()=>fixture(async(s,get)=>{
  const base=row(1,{anonymous_alias_id:alias,alias_account_id:owner,alias_context_id:id(1),public_alias:'anon_1234abcd'});
  for(const changes of [{alias_account_id:id(999)},{alias_context_id:id(999)},{public_alias:'anon_1234abcd\n'},{public_alias:null},{anonymous_alias_id:undefined}]){
    s.rows=[{...base,...changes}];assert.equal((await get('/api/reels/'+id(1))).status,404);
    assert.deepEqual((await get('/api/reels')).body.reels,[]);
  }
}));

test('quarantined lookahead rows do not rewind the continuation cursor',()=>fixture(async(s,get)=>{
  s.rows=[row(3),row(2,{anonymous_alias_id:alias,public_alias:null}),row(1)];
  const r=await get('/api/reels?limit=2');assert.deepEqual(r.body.reels.map(x=>x.id),[id(3)]);
  assert.equal(JSON.parse(Buffer.from(r.body.pagination.nextCursor,'base64url')).id,id(2));
}));

test('malformed, repeated and oversized GET/HEAD cursors are rejected before database IO',()=>fixture(async(s,get)=>{
  for(const query of ['cursor='+ 'x'.repeat(513),'cursor=a&cursor=b','cursor=%25%25%25','cursor='+Buffer.from(JSON.stringify({t:'2026-10-26',id:'bad'})).toString('base64url')]){
    for(const method of ['GET','HEAD'])assert.equal((await get('/API/REELS/?'+query,method)).status,400);
  }
  assert.equal(s.queries.length,0);
}));

test('shared Reel metadata policy reaches interaction and comment guards; denied results stop handlers',()=>fixture(async(s,get)=>{
  s.user={id:id(500)};
  for(const [url,method] of [['/api/reels/'+id(1)+'/comments','GET'],['/api/reels/'+id(1)+'/reaction','DELETE'],['/api/reels/'+id(1)+'/save','POST']]){
    const before=s.queries.length;const r=await get(url,method);assert.equal(r.status,404);
    assert.equal(s.queries.length,before+1);assert(s.queries.at(-1).sql.includes(policy.eligibleReelSQL));
    assert.match(s.queries.at(-1).sql,/public_delivery_status = 'approved'/);
    assert.match(s.queries.at(-1).sql,/FROM blocks b/);assert.match(s.queries.at(-1).sql,/is_private/);
  }
}));

test('private references use bearer delivery; HEAD and Range cannot create cacheable metadata',()=>fixture(async(s,get)=>{
  s.rows=[row(1,{owner_is_private:true})];
  const r=await get('/api/reels','GET',{Range:'bytes=0-2'});
  assert.equal(r.status,200);assert.equal(r.headers['content-range'],undefined);
  assert.equal(r.body.reels[0].video.requiresAuth,true);assert.match(r.body.reels[0].video.url,/\/api\/media\/private\//);
  assert.match(r.headers['cache-control'],/private, no-store/);assert.match(r.headers.vary,/Authorization/);
  const head=await get('/api/reels','HEAD');assert.equal(head.status,200);assert.equal(head.text,'');assert.match(head.headers['cache-control'],/no-store/);
}));

test('database errors stay generic and noncacheable; no fallback or repeated query',()=>fixture(async(s,get)=>{
  s.fail=true;const r=await get('/api/reels');assert.equal(r.status,500);assert.equal(s.queries.length,1);
  assert.equal(r.body.error,'Could not load Reels');assert(!r.text.includes('SQL'));assert.match(r.headers['cache-control'],/no-store/);
}));

test('notification listing and unread counts use identical current Reel access policy',()=>fixture(async(s,get)=>{
  s.user={id:id(500)};
  s.rows=[{id:id(600),type:'like',post_id:null,reel_id:id(1),comment_id:null,actor_account_id:owner,
    anonymous_alias_id:alias,public_alias:'anon_1234abcd',account_type:'normal',username:'never-expose',
    created_at:row(1).created_at,is_read:false}];
  const list=await get('/api/notifications');assert.equal(list.status,200);
  assert.equal(list.body.notifications[0].reelId,id(1));
  assert.deepEqual(list.body.notifications[0].actor,{type:'anonymous',alias:'anon_1234abcd'});
  assert(!list.text.includes('never-expose'));assert(!list.text.includes(owner));
  s.rows=[{unread:1}];const count=await get('/api/notifications/unread-count');assert.equal(count.body.unread,1);
  for(const q of s.queries){assert(q.sql.includes(policy.visibleReelNotificationSQL));assert.equal(q.params[0],id(500));}
  assert.match(count.headers['cache-control'],/no-store/);
}));

test('notification reads require an authenticated fixture actor before database access',()=>fixture(async(s,get)=>{
  for(const url of ['/api/notifications','/api/notifications/unread-count'])assert.equal((await get(url)).status,401);
  assert.equal(s.queries.length,0);
}));

test('actual social HTTP writes commit before returning and use one released client per mutation',()=>fixture(async(s,request)=>{
  s.user={id:owner,accountType:'normal'};s.rows=[row(1)];
  s.transaction=async(sql)=>({rowCount:1,rows:[{id:id(1),account_id:owner,reel_id:id(1),reaction:'like',
    likes:1,dislikes:0,video_media_id:id(201),thumbnail_media_id:id(301),created_at:row(1).created_at}]});
  for(const [url,method,body] of [
    ['/api/reels/'+id(1)+'/reaction','PUT',{reaction:'like'}],
    ['/api/reels/'+id(1)+'/reaction','DELETE'],
    ['/api/reels/'+id(1)+'/save','POST'],
    ['/api/reels/'+id(1)+'/save','DELETE'],
    ['/api/reels/comments/'+id(1),'DELETE'],
    ['/api/reels/'+id(1),'DELETE']]){
    const before=s.queries.length,releaseCount=s.releases.length;
    const r=await request(url,method,{'Content-Type':'application/json'},body);
    assert.equal(r.status,200);assert.equal(r.body.success,true);assert.match(r.headers['cache-control'],/no-store/);
    const tx=s.queries.slice(before).filter(x=>x.transaction);
    assert.equal(tx[0].sql,'BEGIN');assert.equal(tx.at(-1).sql,'COMMIT');
    assert.equal(tx.filter(x=>x.sql==='COMMIT').length,1);assert(!tx.some(x=>x.sql==='ROLLBACK'));
    assert.equal(s.releases.length,releaseCount+1);assert.equal(s.releases.at(-1),undefined);
  }
}));

test('actual social HTTP rejects the closed identity gate and rolls back dependent write failures',()=>fixture(async(s,request)=>{
  s.user={id:owner,accountType:'normal'};s.rows=[row(1)];
  s.transaction=async()=>({rowCount:1,rows:[{id:id(1),account_id:owner}]});
  const comment=await request('/api/reels/'+id(1)+'/comments','POST',{'Content-Type':'application/json'},{content:'synthetic'});
  assert.equal(comment.status,503);assert.match(comment.body.error,/identity schema/);
  assert.equal(s.queries.at(-1).sql,'ROLLBACK');assert(!s.queries.some(x=>/INSERT INTO reel_comments/.test(x.sql)));
  const before=s.queries.length;
  s.transaction=async sql=>{if(sql.includes('DELETE FROM notifications'))throw Error('synthetic notification failure');
    return {rowCount:1,rows:[{id:id(1)}]};};
  const deletion=await request('/api/reels/comments/'+id(1),'DELETE');assert.equal(deletion.status,500);
  const tx=s.queries.slice(before);assert.equal(tx.at(-1).sql,'ROLLBACK');assert(!tx.some(x=>x.sql==='COMMIT'));
  assert.deepEqual(s.releases,[undefined,undefined]);
}));

test('actual social HTTP uncertain COMMIT discards once and never replays or reports success',()=>fixture(async(s,request)=>{
  s.user={id:owner,accountType:'normal'};const lost=Error('synthetic lost commit acknowledgement');
  s.transaction=async sql=>{if(sql==='COMMIT')throw lost;return {rowCount:1,rows:[{id:id(1),account_id:owner,
    video_media_id:id(201),thumbnail_media_id:id(301)}]};};
  const r=await request('/api/reels/'+id(1),'DELETE');assert.equal(r.status,503);assert.equal(r.body.success,false);
  assert.equal(s.queries.filter(x=>x.sql==='BEGIN').length,1);assert.equal(s.queries.filter(x=>x.sql==='COMMIT').length,1);
  assert(!s.queries.some(x=>x.sql==='ROLLBACK'));assert.deepEqual(s.releases,[lost]);assert(!r.text.includes('acknowledgement'));
}));
test('actual social HTTP rechecks Reel visibility and discovered ownership under transaction locks',()=>fixture(async(s,request)=>{
  s.user={id:id(500),accountType:'normal'};s.rows=[row(1)];
  for(const current of [[],[{account_id:id(999)}]]){
    const before=s.queries.length;
    s.transaction=async sql=>sql.includes('FOR SHARE OF r, video, thumb')?{rowCount:current.length,rows:current}:{rowCount:0,rows:[]};
    const r=await request('/api/reels/'+id(1)+'/reaction','PUT',{'Content-Type':'application/json'},{reaction:'like'});
    assert.equal(r.status,404);const tx=s.queries.slice(before).filter(x=>x.transaction);
    assert.deepEqual(Array.from(tx[1].params[0]),[owner,id(500)]);
    assert(tx.some(x=>x.sql.includes(policy.authorizedReelReadSQL)&&x.sql.includes('FOR SHARE OF r, video, thumb')));
    assert.equal(tx.at(-1).sql,'ROLLBACK');assert(!tx.some(x=>/^\s*(INSERT|UPDATE|DELETE)/.test(x.sql)));
  }
}));

test('actual Reel comment edit locks current publication and comment ownership before changing text',()=>fixture(async(s,request)=>{
  s.user={id:id(500),accountType:'normal'};
  s.rows=[{reel_id:id(1),account_id:owner}];
  let denied=false,gif=false;
  s.transaction=async sql=>{
    if(sql.includes('FOR SHARE OF r, video, thumb'))return {rowCount:denied?0:1,rows:denied?[]:[{account_id:owner}]};
    return {rowCount:1,rows:[{id:id(2),reel_id:id(1),content:'edited',gif_provider:gif?'klipy':null,created_at:row(1).created_at}]};
  };
  const edit=()=>request('/api/reels/comments/'+id(2),'PATCH',{'Content-Type':'application/json'},{content:'edited'});
  let r=await edit();assert.equal(r.status,200);assert.equal(r.body.comment.content,'edited');
  assert(!r.text.includes(owner));assert(!r.text.includes('account_id'));assert.equal(s.queries.at(-1).sql,'COMMIT');
  denied=true;let before=s.queries.length;r=await edit();assert.equal(r.status,404);
  assert(!s.queries.slice(before).some(q=>/UPDATE reel_comments/.test(q.sql)));assert.equal(s.queries.at(-1).sql,'ROLLBACK');
  denied=false;gif=true;before=s.queries.length;r=await edit();assert.equal(r.status,409);
  assert(!s.queries.slice(before).some(q=>/UPDATE reel_comments/.test(q.sql)));
}));

test('actual Reel comment data query reuses approval/privacy/revocation policy with its pagination',()=>fixture(async(s,request)=>{
  const cursor=Buffer.from(JSON.stringify({t:row(1).cursor_created_at,id:id(1)})).toString('base64url');
  const comment={id:id(2),reel_id:id(1),content:'synthetic',anonymous_alias_id:alias,
    public_alias:'anon_1234abcd',alias_context_valid:true,account_type:'normal',created_at:row(1).created_at};
  s.readQuery=async sql=>sql.includes('FROM reel_comments rc')?{rowCount:1,rows:[comment]}:{rowCount:1,rows:[{}]};
  const r=await request('/api/reels/'+id(1)+'/comments?cursor='+cursor);
  assert.equal(r.status,200);assert.equal(r.body.comments.length,1);
  assert.deepEqual(r.body.comments[0].author,{type:'anonymous',alias:'anon_1234abcd'});
  assert.equal(s.queries.length,2,'only admission and current-authorized page fetch');
  assert.equal(s.queries[0].sql,policy.authorizedReelReadSQL);
  assert(s.queries[1].sql.includes('AND EXISTS ('+policy.authorizedReelReadSQL+')'));
  assert(s.queries[1].sql.indexOf('AND EXISTS ('+policy.authorizedReelReadSQL+')')<s.queries[1].sql.indexOf('ORDER BY'));
  assert.deepEqual(Array.from(s.queries[1].params),[id(1),null,row(1).cursor_created_at,id(1),21]);
  assert.match(s.queries[1].sql,/public_delivery_status = 'approved'/);
  assert.match(s.queries[1].sql,/FROM follows/);assert.match(s.queries[1].sql,/FROM blocks/);
  assert.match(r.headers['cache-control'],/no-store/);
  // A denied result from the current data statement is never replaced with an
  // earlier cached page. This is projection wiring, not a PG race simulation.
  s.readQuery=async sql=>sql.includes('FROM reel_comments rc')?{rowCount:0,rows:[]}:{rowCount:1,rows:[{}]};
  const denied=await request('/api/reels/'+id(1)+'/comments');assert.deepEqual(denied.body.comments,[]);
}));

test('actual Reel comment GET and HEAD reject malformed cursors before admission or data IO',()=>fixture(async(s,request)=>{
  for(const query of ['cursor='+ 'x'.repeat(513),'cursor=a&cursor=b','cursor=%25%25%25',
    'cursor='+Buffer.from(JSON.stringify({t:'2026-02-30T00:00:00Z',id:id(1)})).toString('base64url')]){
    for(const method of ['GET','HEAD']){
      const r=await request('/API/REELS/'+id(1)+'/COMMENTS/?'+query,method);
      assert.equal(r.status,400);assert.match(r.headers['cache-control'],/no-store/);
    }
  }
  assert.equal(s.queries.length,0);assert.equal(s.releases.length,0);
}));

test('recommended feed uses explicit follows/dislikes and creator diversity without changing the candidate cursor',()=>fixture(async(s,get)=>{
  s.user={id:id(500)};
  s.rows=[row(5,{account_id:id(100),is_followed:true}),row(4,{account_id:id(100),is_followed:true}),
    row(3,{account_id:id(101)}),row(2,{account_id:id(102),is_followed:true,my_reaction:'dislike'}),row(1)];
  const r=await get('/api/reels?limit=4&order=recommended');assert.equal(r.status,200);
  assert.equal(r.body.order,'recommended');assert.deepEqual(r.body.reels.map(x=>x.id),[id(5),id(3),id(4),id(2)]);
  const cursor=r.body.pagination.nextCursor;
  assert.deepEqual(JSON.parse(Buffer.from(cursor,'base64url')),{t:row(2).cursor_created_at,id:id(2),order:'recommended'});
  assert.match(s.queries[0].sql,/ranking_follow.follower_account_id = \$1::uuid/);
  assert(!r.text.includes('account_id'));assert(!r.text.includes('is_followed'));
  s.rows=[row(1)];assert.equal((await get('/api/reels?order=recommended&cursor='+cursor)).status,200);
  const before=s.queries.length;assert.equal((await get('/api/reels?cursor='+cursor)).status,400);assert.equal(s.queries.length,before);
}));

test('invalid ranking options and cursors cannot alter query order or skip authorization',()=>fixture(async(s,get)=>{
  for(const query of ['order=score','order=recommended&order=recent','order=recent%3BDROP','order=recommended&cursor='+Buffer.from(JSON.stringify({t:row(1).cursor_created_at,id:id(1)})).toString('base64url')]){
    assert.equal((await get('/api/reels?'+query)).status,400);
  }
  assert.equal(s.queries.length,0);
}));

test('home Post recommendations reuse bounded ranking without revealing anonymous account IDs',()=>fixture(async(s,get)=>{
  s.user={id:id(500)};
  const post=(n,extra={})=>row(n,{content:'synthetic post',media_id:null,media_url:null,anonymous_alias_id:alias,
    account_type:'anonymous',public_alias:'anon_1234abcd',...extra});
  s.rows=[post(4,{account_id:id(101)}),post(3,{account_id:id(102),is_followed:true}),post(2,{account_id:id(103),my_reaction:'dislike'}),post(1)];
  const r=await get('/api/posts?order=recommended&limit=3');assert.equal(r.status,200);
  assert.deepEqual(r.body.posts.map(x=>x.id),[id(3),id(4),id(2)]);assert.equal(r.body.order,'recommended');
  assert(!r.text.includes('account_id'));assert(!r.text.includes('synthetic-name'));
  const cursor=r.body.pagination.nextCursor;assert.equal(JSON.parse(Buffer.from(cursor,'base64url')).id,id(2));
  const q=s.queries[0];assert.match(q.sql,/FROM blocks b/);assert.match(q.sql,/p.expires_at > NOW\(\)/);assert.match(q.sql,/privacy_follow/);
  s.rows=[];assert.equal((await get('/api/posts?order=recommended&cursor='+cursor)).status,200);
  const before=s.queries.length;assert.equal((await get('/api/posts?cursor='+cursor)).status,400);assert.equal(s.queries.length,before);
}));

test('default home feed remains newest-first with legacy cursor and rejects unknown ranking modes',()=>fixture(async(s,get)=>{
  s.rows=[row(2,{identity_mode:'normal',content:'test'}),row(1,{identity_mode:'normal',content:'test'})];
  const r=await get('/api/posts?limit=1');assert.equal(r.body.order,'recent');assert.equal(r.body.posts[0].id,id(2));
  assert.deepEqual(JSON.parse(Buffer.from(r.body.pagination.nextCursor,'base64url')),{t:row(2).cursor_created_at,id:id(2)});
  const before=s.queries.length;assert.equal((await get('/api/posts?order=unsafe')).status,400);assert.equal(s.queries.length,before);
}));

test('bounded concurrent actual feed HTTP workload preserves privacy, order and cache contracts',()=>fixture(async(s,get)=>{
  const {performance}=require('node:perf_hooks'),{createHash}=require('node:crypto');
  s.user={id:id(500)};s.rows=[row(2,{identity_mode:'normal',is_followed:true}),row(1,{identity_mode:'normal'})];
  const durations=[];let issued=0;const started=performance.now();
  await Promise.all(Array.from({length:8},async()=>{
    for(;;){const i=issued++;if(i>=120)break;const start=performance.now();
      const path=i%2?'/api/posts?order=recommended':'/api/reels?order=recommended';
      const r=await get(path);durations.push(performance.now()-start);
      assert.equal(r.status,200);assert.equal(r.body.order,'recommended');
      assert.equal((r.body.reels||r.body.posts).length,2);assert.match(r.headers['cache-control'],/no-store/);
      assert(!r.text.includes('account_id'));assert(!r.text.includes('is_followed'));
    }
  }));
  const elapsedMs=performance.now()-started;durations.sort((a,b)=>a-b);
  assert.equal(s.queries.length,120);assert.equal(durations.length,120);
  const sources=['backend/routes/reels.js','backend/routes/posts.js','backend/routes/notifications.js','backend/services/reelReadPolicy.js',
    'backend/services/feedRanking.js','backend/services/postIdentity.js','backend/services/identitySchemaReadiness.js',
    'backend/services/mediaPlaybackReference.js','backend/services/mediaPublicUrl.js','backend/middleware/boundedFeedCursor.js',
    'tests/reel-feed-http-20261026.test.cjs'];
  const report={scope:'Actual Express routes; synthetic database and authentication fixture; no PostgreSQL, JWT verification, providers or capacity claim',
    requests:120,concurrency:8,status:'PASS',databaseQueries:0,syntheticQueries:s.queries.length,elapsedMs,
    p50Ms:durations[59],p95Ms:durations[113],p99Ms:durations[118],
    sourcePins:sources.map(file=>({path:file,sha256:createHash('sha256').update(fs.readFileSync(path.join(root,file))).digest('hex')}))};
  const output=path.join(root,'evidence/backend-final-completion',`FEED_HTTP_LOAD_${Date.now()}.json`);
  fs.writeFileSync(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  console.log('FEED_HTTP_LOAD_EVIDENCE '+output);
}));

test('actual GIF routes fail safely on null/malformed provider JSON, redirects and interrupted streams',()=>fixture(async(s,get)=>{
  s.user={id:id(500)};
  for(const provider of [{body:null},{body:[]},{raw:'{'},{body:{result:true},status:302},{abort:true},{error:true}]){
    s.provider=provider;const r=await get('/api/reels/klipy/gifs/trending');assert.equal(r.status,502);
    assert(!r.text.includes('synthetic'));assert(!r.text.includes('api.klipy'));assert.match(r.headers['cache-control'],/no-store/);
  }
  assert.equal(s.queries.length,0);assert.equal(s.providerCalls,6);
}));

test('valid synthetic GIF provider response preserves catalog contract and search input bounds',()=>fixture(async(s,get)=>{
  s.user={id:id(500)};s.provider={body:{result:true,data:{data:[],current_page:1,per_page:24,has_next:false}}};
  const r=await get('/api/reels/klipy/gifs/trending');assert.equal(r.status,200);assert.deepEqual(r.body.items,[]);
  assert.equal((await get('/api/reels/klipy/gifs/search?q='+ 'x'.repeat(101))).status,400);assert.equal(s.providerCalls,1);
}));
