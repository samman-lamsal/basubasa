'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const path=require('node:path');
const routePath=path.resolve(__dirname,'../backend/routes/moderation.js');
const actor='00000001-0000-4000-8000-000000000001';
const target='00000002-0000-4000-8000-000000000001';
const report='00000003-0000-4000-8000-000000000001';
const endpoints=[
 '/reports/:reportId/claim', '/reports/:reportId/dismiss',
 '/reports/:reportId/resolve', '/reports/:reportId/remove-content',
 '/reports/:reportId/suspend-account', '/reports/:reportId/ban-account',
 '/accounts/:accountId/unban', '/reports/:reportId/restrict-account',
 '/accounts/:accountId/unrestrict'
];
function setup({failCoordination=false,failRollback=false,failCommit=false,earlyRollbackFailure=false,failBegin=false,acquireFail=false,finalAuthFail=false,responseFail=false}={}) {
 const routes={},calls=[],releases=[],response={statusCode:200,body:null,
  status(code){this.statusCode=code;return this;},
  json(body){if(body.success&&responseFail)throw Error('synthetic response failure');this.body=body;return this;}};
 const rollbackError=new Error('pg rollback transport lost');
 const commitError=new Error('pg commit acknowledgement lost');
 let firstRollback=true,authChecks=0;
 const client={async query(sql){
  calls.push(sql);
  if(sql==='BEGIN'&&failBegin)throw Error('begin uncertain');
  if(sql==='ROLLBACK') {
   if(failRollback || (earlyRollbackFailure && firstRollback)){firstRollback=false;throw rollbackError;}
   firstRollback=false;return {};
  }
  if(sql==='COMMIT'){if(failCommit)throw commitError;return {};}
  if(sql.includes("UPDATE reports"))return {rowCount:earlyRollbackFailure?0:1,rows:[{id:report,status:'reviewing',post_id:target,comment_id:null,reel_id:null,reel_comment_id:null,reviewed_by_account_id:actor}]};
  if(sql.includes('SELECT status') && sql.includes('FROM reports'))return {rowCount:0,rows:[]};
  if(sql.includes('SELECT') && sql.includes('FROM accounts'))return {rowCount:1,rows:[{id:target,status:'banned',role:'user'}]};
  if(sql.includes('UPDATE accounts'))return {rowCount:1,rows:[{id:target,status:'active',role:'user',auth_version:3}]};
  return {rowCount:1,rows:[]};
 },release(error){releases.push(error);}};
 const coordinator=async()=>{if(failCoordination)throw Error('scope unavailable');};
 const deps={
  '../services/safeErrorLog':{logError(){}},
  express:{Router:()=>({post(name,...handlers){routes[name]=handlers.at(-1);},get(){}})},
  '../db':{connect:async()=>{if(acquireFail)throw Error('pool unavailable');return client;}},
  '../services/reportWriterCoordination':{reportWriterCoordination:coordinator},
  '../services/moderationActorTransactionGuard':{assertModerationActorInTransaction:async()=>{authChecks++;if(finalAuthFail&&authChecks===2)throw Error('session expired');},sendModerationAuthFailure:()=>false},
  '../services/commentV2AccountScopedGate':coordinator,
  '../middleware/auth':()=>{},'../middleware/requireModerator':()=>{},'../middleware/requireAdmin':()=>{}
 };
 const m={exports:{}};
 vm.runInNewContext(fs.readFileSync(routePath,'utf8'),{module:m,exports:m.exports,require:n=>{
  assert(n in deps,`Unexpected dependency: ${n}`);return deps[n];
 },console:{error(){}},Buffer},{filename:'moderation.js'});
 const req={params:{reportId:report,accountId:target},body:{note:'reviewed',durationHours:1},user:{id:actor},moderator:{accountId:actor},admin:{accountId:actor,role:'admin'}};
 return {routes,client,calls,releases,response,req,rollbackError,commitError};
}
for(const endpoint of endpoints) {
 test(`unsafe rollback discards PostgreSQL client for ${endpoint}`,async()=>{
  const x=setup({failCoordination:true,failRollback:true});
  await x.routes[endpoint](x.req,x.response);
  assert.equal(x.response.statusCode,500);
  assert.equal(x.releases.length,1);
  assert.equal(x.releases[0],x.rollbackError);
  assert.deepEqual(x.calls,['BEGIN','ROLLBACK']);
 });
}
test('successful rollback returns clean client to pool',async()=>{
 const x=setup({failCoordination:true});
 await x.routes[endpoints[0]](x.req,x.response);
 assert.equal(x.response.statusCode,500);
 assert.deepEqual(x.releases,[undefined]);
});
test('claim COMMIT uncertainty returns 500 and disposes pg client without rollback or replay',async()=>{
 const x=setup({failCommit:true});
 await x.routes[endpoints[0]](x.req,x.response);
 assert.equal(x.response.statusCode,500);
 assert.equal(x.response.body?.success,false);
 assert.deepEqual(x.calls.filter(s=>s==='COMMIT'||s==='ROLLBACK'),['COMMIT']);
 assert.equal(x.releases[0],x.commitError);
});
test('admin unban COMMIT uncertainty discards connection',async()=>{
 const x=setup({failCommit:true});
 await x.routes['/accounts/:accountId/unban'](x.req,x.response);
 assert.equal(x.response.statusCode,500);
 assert.equal(x.releases[0],x.commitError);
 assert(x.calls.includes('COMMIT'));
});
test('failed early rollback discards without attempting another rollback',async()=>{
 const x=setup({earlyRollbackFailure:true});
 await x.routes[endpoints[0]](x.req,x.response);
 assert.equal(x.response.statusCode,500);
 assert.equal(x.calls.filter(s=>s==='ROLLBACK').length,1);
 assert.equal(x.releases[0],x.rollbackError);
});
test('successful moderation claim commits before success and releases clean client',async()=>{
 const x=setup();
 await x.routes[endpoints[0]](x.req,x.response);
 assert.equal(x.response.statusCode,200);
 assert.equal(x.response.body?.success,true);
 assert.deepEqual(x.releases,[undefined]);
 assert.equal(x.calls.filter(s=>s==='COMMIT').length,1);
});

test('all moderation handlers discard failed BEGIN and safely handle connection acquisition failure',async()=>{
 for(const endpoint of endpoints)for(const acquireFail of [false,true]){
  const x=setup({failBegin:!acquireFail,acquireFail});await x.routes[endpoint](x.req,x.response);
  assert.equal(x.response.statusCode,500);assert.deepEqual(x.calls,acquireFail?[]:['BEGIN']);
  assert.equal(x.releases.length,acquireFail?0:1);if(!acquireFail)assert(x.releases[0] instanceof Error);
 }
});

test('moderation expiry after target work rolls back instead of committing a stale session',async()=>{
 const x=setup({finalAuthFail:true});await x.routes[endpoints[0]](x.req,x.response);
 assert.equal(x.response.statusCode,500);assert(x.calls.some(s=>s.includes('UPDATE reports')));
 assert(!x.calls.includes('COMMIT'));assert.equal(x.calls.at(-1),'ROLLBACK');assert.deepEqual(x.releases,[undefined]);
});

test('moderation response failure after successful COMMIT cannot issue rollback',async()=>{
 const x=setup({responseFail:true});await x.routes[endpoints[0]](x.req,x.response);
 assert.equal(x.response.statusCode,500);assert.equal(x.calls.filter(s=>s==='COMMIT').length,1);
 assert(!x.calls.includes('ROLLBACK'));assert.deepEqual(x.releases,[undefined]);
});
test('readiness remains disabled and V1 moderation gates unchanged',()=>{
 const code=fs.readFileSync(path.resolve(__dirname,'../backend/services/identitySchemaReadiness.js'),'utf8');
 assert.match(code,/IDENTITY_SCHEMA_READY\s*=\s*false/);
 assert.match(code,/IDENTITY_WRITERS_READY\s*=\s*false/);
 const reportService=fs.readFileSync(path.resolve(__dirname,'../backend/services/reportWriterCoordination.js'),'utf8');
 // Contract (2026-11-05): removal is coordinated, not refused; the exact notification delete
 // set is row-locked in id order and revalidated against discovery.
 assert.doesNotMatch(reportService,/if\(removeContent===true\)throw fail\(\)/);
 assert.match(reportService,/ORDER BY id FOR UPDATE/);
 assert.match(reportService,/locked\.rows\.map\(x=>x\.id\)\)!==JSON\.stringify\(before\.notices\.map/);
});
