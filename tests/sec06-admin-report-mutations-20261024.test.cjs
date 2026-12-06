'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const SRC=path.resolve(__dirname,'../backend');
const ACTOR='11111111-1111-4111-8111-111111111111';
const SID='22222222-2222-4222-8222-222222222222';
const RID='33333333-3333-4333-8333-333333333333';
const goodUser={id:ACTOR,sessionId:SID,authVersion:7};
function load(rel,modules){
  const code=fs.readFileSync(path.resolve(SRC,rel),'utf8');
  const module={exports:{}};
  const fn=vm.runInNewContext('(function(require,module,exports){'+code+'\n})',{}, {filename:rel});
  fn((id)=>{if(!Object.hasOwn(modules,id))throw Error('UNMOCKED:'+id);return modules[id]},module,module.exports);
  return module.exports;
}
function fixture({accountRole='admin',accountStatus='active',accountVersion=7,capOutcome='ok',
  missingReport=false,failQuery='',commitFail=false,beginFail=false,rollbackFail=false,
  accountAbsent=false,targetType='post',missingTarget=false,removedTarget=false,zeroTargetUpdate=false,
  zeroReportUpdate=false,zeroTransparency=false,reportStatus='received'}={}){
  const events=[],releases=[];
  const pool={connect:async()=>{events.push('CONNECT');return client}};
  const account={id:ACTOR,role:accountRole,status:accountStatus,auth_version:accountVersion,email_verified_at:new Date()};
  const client={async query(q,params){
    const s=String(q).trim().replace(/\s+/g,' ');
    const op=s.split(' ')[0];events.push(op==='SELECT'&&s.includes('public.accounts')?'ACCOUNT_LOCK':
      op==='SELECT'&&s.includes('FOR UPDATE')?'REPORT_LOCK':
      op==='UPDATE'?'REPORT_UPDATE':
      s.startsWith('INSERT INTO public.basubasa_legal_notice_events')?'HISTORY':
      op==='INSERT'?'TRANSPARENCY':s);events.push('RAW:'+s);
    if(beginFail&&s==='BEGIN')throw Error('BEGIN_FAILED');
    if(commitFail&&s==='COMMIT')throw Error('COMMIT_LOST');
    if(rollbackFail&&s==='ROLLBACK')throw Error('ROLLBACK_FAILED');
    if(failQuery&&s.includes(failQuery))throw Error('QUERY_FAILURE');
    if(s.includes('FROM public.accounts')&&s.includes('FOR UPDATE'))return accountAbsent?{rowCount:0,rows:[]}:{rowCount:1,rows:[account]};
    if(s.includes('FROM public.basubasa_illegal_content_reports')&&s.includes('FOR UPDATE'))return missingReport?{rowCount:0,rows:[]}:{rowCount:1,rows:[{id:RID,target_id:RID,target_type:targetType,status:reportStatus,illegality_category:'terrorism'}]};
    if(s.includes('FROM public.basubasa_child_safety_reports')&&s.includes('FOR UPDATE'))return missingReport?{rowCount:0,rows:[]}:{rowCount:1,rows:[{id:RID,status:'urgent'}]};
    if(/FROM public\.(posts|comments|reels|reel_comments) WHERE id=\$1/.test(s))
      return missingTarget?{rowCount:0,rows:[]}:{rowCount:1,rows:[{id:RID,account_id:ACTOR,deleted_at:removedTarget?'2026-10-24':null}]};
    if(/^UPDATE public\.(posts|comments|reels|reel_comments) SET deleted_at=/.test(s))
      return {rowCount:zeroTargetUpdate?0:1,rows:[]};
    if(s.startsWith('UPDATE public.basubasa_illegal_content_reports'))
      return {rowCount:zeroReportUpdate?0:1,rows:[]};
    if(s.startsWith('INSERT INTO public.basubasa_moderation_transparency'))
      return {rowCount:zeroTransparency?0:1,rows:[]};
    return {rowCount:1,rows:[{}]};
  },release(error){events.push('RELEASE');releases.push(error)}};
  const helper=load('services/adminMutationAuthorization.js',{
    './accountScopedCoordination':{acquireAccountScopedLocks:async(_c,ids)=>{events.push('ACCOUNT_ADVISORY_LOCK');assert.deepEqual(Array.from(ids),[ACTOR])}},
    './readCapability':{signedRead:async(_c,{user,operation})=>{events.push('SIGNED_SESSION');assert.equal(operation,'account');assert.equal(user.sessionId,SID);return capOutcome==='ok'?{outcome:'ok',account:{auth_version:7,status:'active',email_verified_at:new Date()}}:{outcome:'invalid'}}}
  });
  const registered=[];const express={Router(){const r={use(){},post(p,...args){registered.push({method:'post',path:p,handler:args.at(-1)})},get(){}};return r}};
  const route=load('routes/privacy.js',{
    'express':express,'../db':pool,'../services/adminMutationAuthorization':helper,
    // privacy.js now imports the shared social writer transaction for its non-admin routes.
    // Admin report mutations must never use it: any call fails the test.
    '../services/accountWriterTransaction':async()=>{events.push('UNEXPECTED_ACCOUNT_WRITER_TRANSACTION');throw Error('ACCOUNT_WRITER_TRANSACTION_NOT_EXPECTED')},
    '../services/safeErrorLog':{logError(){}},
    // T-1 added Turnstile to the public notice route. Admin mutations never run it: pass-through middleware only.
    '../services/turnstile':{requireTurnstile:()=>(_req,_res,next)=>next()},
    '../middleware/auth':(_q,_r,next)=>next(),
    '../middleware/requireAdmin':(_q,_r,next)=>next(),
    '../middleware/optionalAuth':(_q,_r,next)=>next()
  });
  function handler(path){const item=registered.find(x=>x.path===path);assert.ok(item,'missing route '+path);return item.handler}
  async function call(url,body={},user=goodUser,action='action'){
    const res={code:200,body:null,status(n){this.code=n;return this},json(o){this.body=o;return this}};
    const params={reportId:RID,action};
    await handler(url)({body,user,params},res);
    return res;
  }
  return {events,releases,pool,client,helper,handler,call};
}
const IL='/illegal-content-reports/:reportId/:action';
const CH='/child-safety-reports/:reportId/report-authority';
const legal={note:'Reviewed and documented',escalatedTo:'Authority'};
const child={authority:'Test Authority',externalReportId:'R-1',notes:'Acknowledged'};
for(const [name,url,body] of [['illegal',IL,legal],['child',CH,child]]){
  test(`${name}: account and signed session rechecked before report lock and write`,async()=>{
    const f=fixture();const res=await f.call(url,body);
    assert.equal(res.code,200);assert.equal(res.body.success,true);
    const e=f.events;
    assert.ok(e.indexOf('ACCOUNT_ADVISORY_LOCK')<e.indexOf('ACCOUNT_LOCK'));
    assert.ok(e.indexOf('ACCOUNT_LOCK')<e.indexOf('SIGNED_SESSION'));
    assert.ok(e.indexOf('SIGNED_SESSION')<e.indexOf('REPORT_LOCK'));
    assert.ok(e.indexOf('REPORT_LOCK')<e.indexOf('REPORT_UPDATE'));
    assert.ok(e.indexOf('REPORT_UPDATE')<e.indexOf('COMMIT'));
    assert.equal(f.releases.length,1);assert.equal(f.releases[0],undefined);
  });
  test(`${name}: revoked admin role blocks target SELECT and UPDATE`,async()=>{
    const f=fixture({accountRole:'user'});const res=await f.call(url,body);
    assert.equal(res.code,403);assert.ok(!f.events.includes('REPORT_LOCK'));
    assert.ok(!f.events.includes('REPORT_UPDATE'));assert.ok(f.events.includes('ROLLBACK'));
    assert.ok(f.releases[0] && typeof f.releases[0].message==='string');
  });
  test(`${name}: revoked signed session blocks report`,async()=>{
    const f=fixture({capOutcome:'invalid'});const res=await f.call(url,body);
    assert.equal(res.code,403);assert.ok(!f.events.includes('REPORT_LOCK'));
    assert.ok(!f.events.includes('REPORT_UPDATE'));assert.ok(f.events.includes('ROLLBACK'));
  });
  test(`${name}: stale auth version fails before signed read and report`,async()=>{
    const f=fixture({accountVersion:8});const res=await f.call(url,body);
    assert.equal(res.code,403);assert.ok(!f.events.includes('SIGNED_SESSION'));
    assert.ok(!f.events.includes('REPORT_LOCK'));
  });
  test(`${name}: missing report is 404 with rollback, no UPDATE`,async()=>{
    const f=fixture({missingReport:true});const res=await f.call(url,body);
    assert.equal(res.code,404);assert.ok(f.events.includes('ROLLBACK'));assert.ok(!f.events.includes('REPORT_UPDATE'));
  });
  test(`${name}: target UPDATE error triggers rollback & discarded client`,async()=>{
    const f=fixture({failQuery:'UPDATE public.basubasa_'});const res=await f.call(url,body);
    assert.equal(res.code,500);assert.ok(f.events.includes('ROLLBACK'));
    assert.ok(f.releases[0] && typeof f.releases[0].message==='string');
  });
  test(`${name}: lost COMMIT acknowledgment never issues ROLLBACK`,async()=>{
    const f=fixture({commitFail:true});const res=await f.call(url,body);
    assert.equal(res.code,500);assert.ok(f.events.includes('COMMIT'));
    assert.ok(!f.events.includes('ROLLBACK'));assert.ok(f.releases[0] && typeof f.releases[0].message==='string');
  });
  test(`${name}: invalid user fails without database connection`,async()=>{
    const f=fixture();const res=await f.call(url,body,{id:ACTOR,authVersion:7});
    assert.equal(res.code,401);assert.ok(!f.events.includes('CONNECT'));
  });
  test(`${name}: failed BEGIN discards client without ROLLBACK`,async()=>{
    const f=fixture({beginFail:true});const res=await f.call(url,body);
    assert.equal(res.code,500);assert.ok(!f.events.includes('ROLLBACK'));
    assert.ok(f.releases[0] && typeof f.releases[0].message==='string');
  });
}
test('illegal: action writes transparency after report mutation',async()=>{
 const f=fixture();const res=await f.call(IL,legal);assert.equal(res.code,200);
 assert.ok(f.events.indexOf('REPORT_UPDATE')<f.events.indexOf('TRANSPARENCY'));
 assert.ok(f.events.indexOf('TRANSPARENCY')<f.events.indexOf('COMMIT'));
});
test('illegal: review does not create a transparency record',async()=>{
 const f=fixture();const res=await f.call(IL,{},goodUser,'review');assert.equal(res.code,200);
 assert.ok(!f.events.includes('TRANSPARENCY'));
 // B-1: every decision, including review, writes exactly one history row before COMMIT.
 assert.equal(f.events.filter(x=>x==='HISTORY').length,1);
 assert.ok(f.events.indexOf('HISTORY')<f.events.indexOf('COMMIT'));
});
test('child: validation happens before acquiring a connection',async()=>{
 const f=fixture();const res=await f.call(CH,{authority:''});assert.equal(res.code,400);
 assert.ok(!f.events.includes('CONNECT'));
});


for (const targetType of ['post','comment','reel','reel_comment']) {
 test(`illegal action: ${targetType} soft-deletes exact reported target before audit and commit`,async()=>{
   const f=fixture({targetType});const r=await f.call(IL,legal);
   assert.equal(r.code,200);
   const list=f.events.map(String);
   const sel=list.findIndex(x=>x.includes(`FROM public.${targetType==='reel_comment'?'reel_comments':targetType==='comment'?'comments':targetType==='post'?'posts':'reels'} WHERE id=$1 FOR UPDATE`));
   const upd=list.findIndex(x=>x.includes('UPDATE public.')&&x.includes('SET deleted_at='));
   const cleanup=list.findIndex(x=>x.includes('DELETE FROM public.notifications'));
   const reportWrite=list.findIndex(x=>x.includes('UPDATE public.basubasa_illegal_content_reports'));
   assert.ok(sel>=0&&upd>sel&&cleanup>upd&&reportWrite>cleanup);
   assert.ok(list.includes('COMMIT'));
   const audit=f.events.filter(x=>x==='TRANSPARENCY');assert.equal(audit.length,1);
   // B-1: one history row, written after the report update and before COMMIT.
   assert.equal(f.events.filter(x=>x==='HISTORY').length,1);
   assert.ok(f.events.indexOf('HISTORY')>list.findIndex(x=>x.includes('UPDATE public.basubasa_illegal_content_reports'))&&f.events.indexOf('HISTORY')<f.events.indexOf('COMMIT'));
 });
}
for(const [name,opts,status] of [
 ['missing target',{missingTarget:true},404],
 ['already deleted target',{removedTarget:true},409],
 ['zero soft-delete rows',{zeroTargetUpdate:true},409],
 ['unsupported story',{targetType:'story'},409],
 ['unsupported profile',{targetType:'profile'},409]
])test(`illegal action fails closed on ${name}`,async()=>{
 const f=fixture(opts);const r=await f.call(IL,legal);
 assert.equal(r.code,status);
 assert.ok(f.events.includes('ROLLBACK'));
 assert.ok(!f.events.some(x=>String(x).includes('UPDATE public.basubasa_illegal_content_reports')));
 assert.ok(!f.events.includes('TRANSPARENCY'));
 assert.ok(!f.events.includes('HISTORY'));
 assert.ok(!f.events.includes('COMMIT'));
});
test('illegal action: notification cleanup failure rolls back removal and audit',async()=>{
 const f=fixture({failQuery:'DELETE FROM public.notifications'});const r=await f.call(IL,legal);
 assert.equal(r.code,500);
 assert.ok(f.events.includes('ROLLBACK'));
 assert.ok(!f.events.includes('TRANSPARENCY'));
 assert.ok(!f.events.includes('HISTORY'));
 assert.ok(!f.events.includes('COMMIT'));
});

for(const [name,opts,code] of [
 ['report update missing',{zeroReportUpdate:true},409],
 ['audit insert missing',{zeroTransparency:true},500],
 ['already processed report',{reportStatus:'actioned'},409]
])test(`illegal action: ${name} rolls back instead of claiming success`,async()=>{
 const f=fixture(opts);const r=await f.call(IL,legal);
 assert.equal(r.code,code);
 assert.ok(f.events.includes('ROLLBACK'));
 assert.ok(!f.events.includes('COMMIT'));
});
