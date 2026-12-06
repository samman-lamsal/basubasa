'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const path=require('node:path');
const guard=require('../backend/services/moderationActorTransactionGuard');
const actor='00000001-0000-4000-8000-000000000001';
const target='00000002-0000-4000-8000-000000000001';
const report='00000003-0000-4000-8000-000000000001';
const session='00000004-0000-4000-8000-000000000001';
const reportPaths=['claim','dismiss','resolve','remove-content','suspend-account','ban-account','restrict-account'];
const endpoints=[...reportPaths.map(k=>'/reports/:reportId/'+k),'/accounts/:accountId/unban','/accounts/:accountId/unrestrict'];
function make({status='active',role='moderator',authVersion=8,sessionAvailable=true,rollbackError=false,accountFound=true,accountDeactivated=false,missingLockFunction=null}={}) {
 const calls=[],releases=[],routes={};
 const account={id:actor,role,status,auth_version:authVersion,deactivated_at:accountDeactivated?'yesterday':null,deletion_requested_at:null};
 const client={async query(sql,params){
  calls.push({sql,params});
  if(sql==='ROLLBACK'&&rollbackError)throw Error('transport rollback failed');
  if(sql.includes('FROM public.basubasa_lock_account_for_share($1)')){
   if(missingLockFunction==='account')throw Object.assign(new Error('required account lock function is missing'),{code:'42883'});
   return accountFound?{rowCount:1,rows:[account]}:{rowCount:0,rows:[]};
  }
  if(sql.includes('FROM public.basubasa_lock_session_for_share($1, $2)')){
   if(missingLockFunction==='session')throw Object.assign(new Error('required session lock function is missing'),{code:'42883'});
   return {rowCount:sessionAvailable?1:0,rows:sessionAvailable?[{id:session}]:[]};
  }
  if(/FROM public\.(accounts|sessions)\b/.test(sql))throw new Error('Unsafe direct-table lock fallback detected');
  if(sql.includes('UPDATE reports'))return {rowCount:1,rows:[{id:report,status:'reviewing',reviewed_by_account_id:actor}]};
  return {rowCount:1,rows:[{id:report}]};
 },release(err){releases.push(err)}};
 const deps={
  '../services/safeErrorLog':{logError(){}},
  express:{Router:()=>({post(name,...chain){routes[name]=chain.at(-1)},get(){}})},
  '../db':{connect:async()=>client},
  '../services/reportWriterCoordination':{reportWriterCoordination:async()=>{}},
  '../services/moderationActorTransactionGuard':guard,
  '../services/commentV2AccountScopedGate':async()=>{},
  '../middleware/auth':()=>{},'../middleware/requireModerator':()=>{},'../middleware/requireAdmin':()=>{}
 };
 const m={exports:{}};
 vm.runInNewContext(fs.readFileSync(path.resolve(__dirname,'../backend/routes/moderation.js'),'utf8'),{module:m,exports:m.exports,require:n=>{assert(n in deps,'unknown import: '+n);return deps[n];},console:{error(){}},Buffer});
 const req={params:{reportId:report,accountId:target},body:{note:'reviewed',durationHours:1},
  user:{id:actor,sessionId:session,authVersion:8},moderator:{accountId:actor,role:'moderator'},admin:{accountId:actor,role:'admin'}};
 const res={code:200,body:null,status(n){this.code=n;return this},json(v){this.body=v;return this}};
 return {client,req,res,calls,releases,routes,account};
}
function adjustForPath(x,endpoint){if(endpoint.includes('ban-account')||endpoint.includes('/accounts/')){x.req.admin.role='admin';x.account.role=x.account.role==='moderator'?'admin':x.account.role;}}
for(const endpoint of endpoints) {
 for(const scenario of ['role_removed','session_revoked','auth_version_changed']) {
  test(endpoint+' denies stale authorization: '+scenario,async()=>{
   const opts=scenario==='role_removed'?{role:'user'}:scenario==='session_revoked'?{sessionAvailable:false}:{authVersion:9};
   const x=make(opts); adjustForPath(x,endpoint);
   if(scenario==='role_removed')x.account.role='user';
   await x.routes[endpoint](x.req,x.res);
   assert.equal(x.res.code,scenario==='session_revoked'?401:403);
   assert.equal(x.res.body.success,false);
   assert.deepEqual(x.calls.map(c=>c.sql==='BEGIN'||c.sql==='ROLLBACK'?c.sql:'query').filter(x=>x!=='query'),['BEGIN','ROLLBACK']);
   assert(!x.calls.some(c=>/\b(INSERT|UPDATE|DELETE)\b/.test(c.sql)),'no moderation mutation must occur');
   assert(!x.calls.some(c=>c.sql==='COMMIT'));
   assert.equal(x.releases.length,1);
   assert.equal(x.releases[0],undefined);
  });
 }
}
test('valid moderator requires restricted account and session lock functions',async()=>{
 const x=make();
 await guard.assertModerationActorInTransaction(x.client,x.req,false);
 assert.equal(x.calls.length,2);
 assert.match(x.calls[0].sql,/FROM public\.basubasa_lock_account_for_share\(\$1\)/);
 assert.deepEqual(x.calls[0].params,[actor]);
 assert.match(x.calls[1].sql,/FROM public\.basubasa_lock_session_for_share\(\$1, \$2\)/);
 assert.deepEqual(x.calls[1].params,[session,actor]);
});
test('invalid request binding rejected before touching database',async()=>{
 const x=make();x.req.admin.accountId=target;
 await assert.rejects(guard.assertModerationActorInTransaction(x.client,x.req,true),e=>e.code==='MODERATION_AUTH_REVOKED');
 assert.equal(x.calls.length,0);
});
test('inactive or deactivated actor is forbidden under transaction',async()=>{
 for(const opts of [{status:'restricted'},{accountDeactivated:true},{accountFound:false}]){
  const x=make(opts);
  await assert.rejects(guard.assertModerationActorInTransaction(x.client,x.req,false),e=>e.code=== (opts.accountFound===false?'MODERATION_AUTH_REVOKED':'MODERATION_ACTOR_FORBIDDEN'));
 }
});
test('uncertain rollback never returns a clean authorization error',async()=>{
 const x=make({role:'user',rollbackError:true});
 await x.routes[endpoints[0]](x.req,x.res);
 assert.equal(x.res.code,500);
 assert.equal(x.releases.length,1);
 assert.match(x.releases[0]?.message||'',/transport rollback failed/);
});
test('moderation actor authorization runs before write in a valid claim',async()=>{
 const x=make();
 await x.routes[endpoints[0]](x.req,x.res);
 assert.equal(x.res.code,200);
 const accountIx=x.calls.findIndex(c=>c.sql.includes('FROM public.basubasa_lock_account_for_share('));
 const sessionIx=x.calls.findIndex(c=>c.sql.includes('FROM public.basubasa_lock_session_for_share('));
 const mutationIx=x.calls.findIndex(c=>c.sql.includes('UPDATE reports'));
 assert(0<accountIx && accountIx<sessionIx && sessionIx<mutationIx);
 assert(x.calls.some(c=>c.sql==='COMMIT'));
});

// Missing SECURITY DEFINER functions must fail closed. Never fall back to direct
// table locks: a PostgreSQL 42883 aborts the transaction.
for(const missingLockFunction of ['account','session']) {
 test('missing '+missingLockFunction+' lock function aborts moderation without a write',async()=>{
  const x=make({missingLockFunction});
  await x.routes[endpoints[0]](x.req,x.res);
  assert.equal(x.res.code,500);
  assert.equal(x.res.body.success,false);
  assert(!x.calls.some(c=>c.sql==='COMMIT'));
  assert(!x.calls.some(c=>c.sql.includes('UPDATE reports')));
  assert(x.calls.some(c=>c.sql==='ROLLBACK'));
  assert.equal(x.releases.length,1);
 });
}
