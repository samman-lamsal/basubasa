'use strict';
// Synthetic service/real transaction-helper tests. No DB or network usage.
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const root=path.join(__dirname,'..');
const target=process.env.BASUBASA_LATE_CHILD_SERVICE_FILE ||
  path.join(root,'backend/services/trustedLateChildSafetyCandidate.js');
const helper=process.env.BASUBASA_RIGHTS_TX_FILE ||
  path.join(root,'backend/services/rightsReviewTransaction.js');
function load(src, deps, context={}) {
 const m={exports:{}};
 vm.runInNewContext(fs.readFileSync(src,'utf8'),{
   module:m,exports:m.exports,require:k=>{if(!(k in deps))throw Error('Unexpected require '+k);return deps[k]},
   ...context
 },{filename:src});return m.exports;
}
const txn=load(helper,{});
const guard=require('../backend/services/moderationActorTransactionGuard');
let authCalls=0;
const service=load(target,{
 './rightsReviewTransaction':txn,
 './moderationActorTransactionGuard':{assertModerationActorInTransaction:async(...args)=>{authCalls++;return guard.assertModerationActorInTransaction(...args);}}
},{process:{env:{BASUBASA_TRUSTED_LATE_CHILD_INTAKE_ENABLED:'1'}}});
const OFF=load(target,{
 './rightsReviewTransaction':txn,
 './moderationActorTransactionGuard':{assertModerationActorInTransaction:async()=>{throw Error('must not auth')}}
},{process:{env:{}}});
const UUIDS={actor:'11111111-1111-4111-8111-111111111111',owner:'22222222-2222-4222-8222-222222222222',
 post:'33333333-3333-4333-8333-333333333333',media:'44444444-4444-4444-8444-444444444444',
 other:'55555555-5555-4555-8555-555555555555',report:'66666666-6666-4666-8666-666666666666'};
const req=()=>({user:{id:UUIDS.actor,sessionId:UUIDS.other,authVersion:2},admin:{accountId:UUIDS.actor,role:'admin'}});
const input=()=>({postId:UUIDS.post});
function mock(o={}) {
 const calls=[],releases=[];let authChecks=0,stagedReport=false,stagedRestriction=false;
 const state={reports:0,restrictions:0};
 const original=Object.assign(new Error('synthetic SQL error'),{code:o.code||'42501'});
 const client={query:async(sql,params=[])=>{
   const s=String(sql).replace(/\s+/g,' ').trim();calls.push({s,params});
   if(o.sqlError && s.includes(o.sqlError))throw original;
   if(s==='ROLLBACK' && o.rollbackFail)throw Error('rollback failed');
   if(s==='COMMIT'){state.reports+=Number(stagedReport);state.restrictions+=Number(stagedRestriction);if(o.commitAckLost)throw original;}
   if(s.includes('basubasa_lock_account_for_share')){authChecks++;return {rowCount:1,rows:[{
     id:UUIDS.actor,role:o.demoted&&authChecks===2?'user':'admin',status:'active',auth_version:2,deactivated_at:null,deletion_requested_at:null}]};}
   if(s.includes('basubasa_lock_session_for_share'))return {rowCount:o.revoked&&authChecks===(o.revokeAt||2)?0:1,rows:[{id:UUIDS.other}]};
   if(s.includes('SELECT id,status FROM public.accounts'))return {rowCount:1,rows:[{id:o.owner||UUIDS.owner,status:o.ownerStatus||'active'}]};
   if(s.includes('UPDATE public.accounts')){stagedRestriction=true;return {rowCount:o.noRestriction?0:1,rows:[{id:UUIDS.owner}]};}
   if(s.includes('FROM public.posts')) return o.postMissing?{rowCount:0,rows:[]}: {rowCount:1,rows:[{
     id:UUIDS.post,account_id:o.ownerChanged&&s.includes('FOR UPDATE')?UUIDS.other:(o.owner||UUIDS.owner),media_id:UUIDS.media,deleted_at:null}]};
   if(s.includes('FROM public.media_assets')) return {rowCount:1,rows:[{
     id:UUIDS.media,owner_account_id:o.mediaOwner||UUIDS.owner,status:'ready',deleted_at:o.mediaDeleted===undefined?null:o.mediaDeleted}]};
   if(s.includes('FROM public.basubasa_media_deletion_seals_v1')){if(o.onSeal)await o.onSeal();return o.seal===null?{rowCount:0,rows:[]}: {rowCount:1,rows:[{state:o.seal||'deleting'}]};}
   if(s.includes('FROM public.basubasa_media_cleanup_queue')) return o.queue?{rowCount:1,rows:[{state:o.queue}]}:{rowCount:0,rows:[]};
   if(s.includes('FROM public.basubasa_child_safety_reports')) return {rowCount:o.duplicate?1:0,rows:o.duplicate?[{id:UUIDS.report}]:[]};
   if(s.includes('INSERT INTO public.basubasa_child_safety_reports')){stagedReport=true;assert.equal(params[3],UUIDS.actor);return {rowCount:1,rows:[{
     id:UUIDS.report,status:'urgent',preservation_unconfirmed:o.receipt===undefined?true:o.receipt}]};}
   return {rowCount:1,rows:[]};
 },release:e=>releases.push(e)};
 return {pool:{connect:async()=>client},state,original,calls,releases,has:q=>calls.some(x=>x.s.includes(q)),count:q=>calls.filter(x=>x.s.includes(q)).length};
}

test('default-off never opens DB or exposes late path',async()=>{
 const s=mock();const r=await OFF.createTrustedLateChildPostIncident(s.pool,req(),input());
 assert.equal(r.status,404); assert.equal(s.calls.length,0);
});
test('rejects caller media or owner injection before any DB access',async()=>{
 const s=mock();const r=await service.createTrustedLateChildPostIncident(s.pool,req(),{postId:UUIDS.post,mediaId:UUIDS.other});
 assert.equal(r.status,400);assert.equal(s.calls.length,0);
});
test('rejects missing moderator identity before DB access',async()=>{
 const s=mock();const r=await service.createTrustedLateChildPostIncident(s.pool,{user:{id:UUIDS.actor}},input());
 assert.equal(r.status,403);assert.equal(s.calls.length,0);
});
test('verified advanced seal creates urgent uncertain incident, restricts owner and commits',async()=>{
 const s=mock({seal:'deleting'});const before=authCalls;
 const r=await service.createTrustedLateChildPostIncident(s.pool,req(),input());
 assert.equal(r.abort,false);assert.equal(r.incident.preservationUnconfirmed,true);
 assert.equal(s.count('INSERT INTO public.basubasa_child_safety_reports'),1);
 assert.equal(s.count('INSERT INTO public.basubasa_media_cleanup_holds'),0);
 assert.equal(s.count('UPDATE public.accounts'),1);
 assert.equal(s.count('COMMIT'),1);assert.equal(authCalls-before,2);
 assert.equal(s.releases.length,1);
});
test('unknown deletion seal aborts with no incident or restriction',async()=>{
 const s=mock({seal:'bogus'});const r=await service.createTrustedLateChildPostIncident(s.pool,req(),input());
 assert.equal(r.status,503);assert.equal(s.count('ROLLBACK'),1);
 assert.equal(s.count('INSERT INTO public.basubasa_child_safety_reports'),0);
});
test('unknown cleanup state fails closed',async()=>{
 const s=mock({queue:'surprise'});const r=await service.createTrustedLateChildPostIncident(s.pool,req(),input());
 assert.equal(r.status,503);assert.equal(s.count('COMMIT'),0);
});
test('missing Post cannot fabricate media identity',async()=>{
 const s=mock({postMissing:true});const r=await service.createTrustedLateChildPostIncident(s.pool,req(),input());
 assert.equal(r.status,404);assert.equal(s.count('INSERT INTO public.basubasa_child_safety_reports'),0);
});
test('media owner mismatch is rejected before any incident write',async()=>{
 const s=mock({mediaOwner:UUIDS.other});const r=await service.createTrustedLateChildPostIncident(s.pool,req(),input());
 assert.equal(r.status,404);assert.equal(s.count('INSERT INTO public.basubasa_child_safety_reports'),0);
});
test('safe pre-I/O media remains on established urgent intake path',async()=>{
 const s=mock({seal:null});const r=await service.createTrustedLateChildPostIncident(s.pool,req(),input());
 assert.equal(r.status,409);assert.equal(s.count('INSERT INTO public.basubasa_child_safety_reports'),0);
});
test('existing active report blocks duplicate intake',async()=>{
 const s=mock({duplicate:true});const r=await service.createTrustedLateChildPostIncident(s.pool,req(),input());
 assert.equal(r.status,409);assert.equal(s.count('INSERT INTO public.basubasa_child_safety_reports'),0);
});
test('absent or false preservation receipt rolls back and never restricts account',async()=>{
 const s=mock({receipt:false});await assert.rejects(service.createTrustedLateChildPostIncident(s.pool,req(),input()),/durable, explicitly uncertain/);
 assert.equal(s.count('ROLLBACK'),1);assert.equal(s.count('UPDATE public.accounts'),0);assert.equal(s.count('COMMIT'),0);
});
test('SQL failure rolls back; no fabricated success',async()=>{
 const s=mock({sqlError:'INSERT INTO public.basubasa_child_safety_reports'});
 await assert.rejects(service.createTrustedLateChildPostIncident(s.pool,req(),input()),/synthetic SQL error/);
 assert.equal(s.count('ROLLBACK'),1);assert.equal(s.count('COMMIT'),0);
});
test('failed COMMIT discards transaction connection',async()=>{
 const s=mock({sqlError:'COMMIT'});
 await assert.rejects(service.createTrustedLateChildPostIncident(s.pool,req(),input()),/synthetic SQL error/);
 assert.equal(s.count('COMMIT'),1);assert.equal(s.releases.length,1);
 assert.ok(s.releases[0] instanceof Error);
});

for(const code of ['23514','42501','42P01','42883'])test(`original SQLSTATE ${code} propagates with rollback and no durable incident`,async()=>{
 const s=mock({sqlError:'INSERT INTO public.basubasa_child_safety_reports',code});
 await assert.rejects(service.createTrustedLateChildPostIncident(s.pool,req(),input()),e=>e===s.original);
 assert.equal(s.state.reports,0);assert.equal(s.state.restrictions,0);assert.equal(s.count('ROLLBACK'),1);assert.equal(s.releases.length,1);
});
for(const o of [{revoked:true},{demoted:true},{noRestriction:true}])test(`final actor/restriction check rolls back ${JSON.stringify(o)}`,async()=>{
 const s=mock(o);await assert.rejects(service.createTrustedLateChildPostIncident(s.pool,req(),input()));
 assert.equal(s.count('COMMIT'),0);assert.equal(s.state.reports,0);assert.equal(s.releases.length,1);
});
test('failed BEGIN and failed rollback discard once without replacing original error',async()=>{
 for(const o of [{sqlError:'BEGIN'},{sqlError:'INSERT INTO public.basubasa_child_safety_reports',rollbackFail:true}]){
   const s=mock(o);await assert.rejects(service.createTrustedLateChildPostIncident(s.pool,req(),input()),e=>e===s.original);
   assert.equal(s.releases.length,1);assert(s.releases[0]);assert.equal(s.count('ROLLBACK'),o.rollbackFail?1:0);
 }
});
test('lost COMMIT acknowledgement neither rolls back nor replays committed incident',async()=>{
 const s=mock({commitAckLost:true});await assert.rejects(service.createTrustedLateChildPostIncident(s.pool,req(),input()),e=>e===s.original);
 assert.equal(s.state.reports,1);assert.equal(s.state.restrictions,1);assert.equal(s.count('COMMIT'),1);
 assert.equal(s.count('ROLLBACK'),0);assert.equal(s.releases.length,1);assert.equal(s.releases[0],s.original);
});
test('ownership change during discovery is rejected before media/report writes',async()=>{
 const s=mock({ownerChanged:true});const r=await service.createTrustedLateChildPostIncident(s.pool,req(),input());
 assert.equal(r.status,404);assert.equal(s.count('INSERT INTO'),0);assert.equal(s.count('ROLLBACK'),1);
});
test('controlled deletion-state change while awaiting seal never implies preserved bytes',async()=>{
 let resume;const barrier=new Promise(r=>resume=r),o={seal:'sealed',onSeal:()=>barrier};const s=mock(o);
 const pending=service.createTrustedLateChildPostIncident(s.pool,req(),input());
 await new Promise(r=>setImmediate(r));assert.equal(s.count('INSERT INTO'),0);o.seal='deleting';resume();
 const result=await pending;assert.equal(result.incident.preservationUnconfirmed,true);
 assert.equal(result.incident.physicalPreservationVerified,false);assert.equal(s.count('INSERT INTO public.basubasa_media_cleanup_holds'),0);
});
test('already restricted account retains incident without weakening or rewriting its state',async()=>{
 const s=mock({ownerStatus:'suspended'});assert.equal((await service.createTrustedLateChildPostIncident(s.pool,req(),input())).abort,false);
 assert.equal(s.count('UPDATE public.accounts'),0);assert.equal(s.state.reports,1);
});

// Actual Express router, service, authorization guard and transaction helper.
// Principal and SQL replies are synthetic. No JWT/PG/provider acceptance claim.
async function httpScenario(o,work){
 const {createRequire}=require('node:module'),http=require('node:http');
 const local=createRequire(path.join(root,'backend/routes/privacy.js')),express=local('express'),s=mock(o);
 const route=load(path.join(root,'backend/routes/privacy.js'),{
   express,'../db':s.pool,'../services/safeErrorLog':{logError(){}},'../services/accountWriterTransaction':{},
   // T-1: Turnstile guards only the public notice route; pass-through here (these tests never call that route).
   '../services/turnstile':{requireTurnstile:()=>(_q,_r,next)=>next()},
   '../services/adminMutationAuthorization':{AdminMutationAuthorizationError:class extends Error{}},
   '../middleware/auth':(request,response,next)=>{request.user=req().user;next();},
   '../middleware/optionalAuth':()=>{throw Error('Unrelated public intake must not execute');},
   '../middleware/requireAdmin':(request,response,next)=>{if(o.notAdmin)return response.sendStatus(403);request.admin=req().admin;next();},
   '../services/trustedLateChildSafetyCandidate':service
 },{process:{env:{BASUBASA_TRUSTED_LATE_CHILD_INTAKE_ENABLED:o.disabled?'0':'1'}},Buffer});
 const app=express();app.use(express.json());app.use('/api/privacy',route);const server=http.createServer(app);
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const send=body=>new Promise((resolve,reject)=>{
   const request=http.request({host:'127.0.0.1',port:server.address().port,path:'/api/privacy/admin/child-safety-reports/late-post-intake',method:'POST',headers:{'Content-Type':'application/json'},agent:false},response=>{
    let text='';response.on('data',b=>text+=b);response.on('end',()=>resolve({status:response.statusCode,text,headers:response.headers}));
   });request.on('error',reject);request.setTimeout(3000,()=>request.destroy(Error('local test timeout')));request.end(JSON.stringify(body));
 });try{await work(send,s);}finally{await new Promise(r=>server.close(r));}
}
test('HTTP late incident exposes only an uncacheable uncertainty receipt after commit',()=>httpScenario({},async(send,s)=>{
 const r=await send(input());assert.equal(r.status,201);assert.match(r.headers['cache-control'],/no-store/);
 assert.equal(JSON.parse(r.text).incident.physicalPreservationVerified,false);assert.equal(s.state.reports,1);
 for(const id of [UUIDS.actor,UUIDS.owner,UUIDS.media])assert(!r.text.includes(id));
}));
test('HTTP flag, admin middleware and supplied-media injection deny without incident',async()=>{
 for(const [o,body,status] of [[{disabled:true},input(),404],[{notAdmin:true},input(),403],[{}, {...input(),mediaId:UUIDS.other},400]])
 await httpScenario(o,async(send,s)=>{assert.equal((await send(body)).status,status);assert.equal(s.calls.length,0);});
});
test('HTTP final revocation and lost COMMIT return failure, never an incident receipt',async()=>{
 for(const o of [{revoked:true},{commitAckLost:true}])await httpScenario(o,async(send,s)=>{
   const r=await send(input());assert.equal(r.status,503);assert(!r.text.includes(UUIDS.report));assert.equal(s.releases.length,1);
 });
});
