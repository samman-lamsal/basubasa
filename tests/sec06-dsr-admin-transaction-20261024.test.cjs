'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {processDsrAdminMutation,DsrActionError}=require('../backend/services/privacyDsrAdminMutation');
const id='11111111-1111-4111-8111-111111111111';
const sid='22222222-2222-4222-8222-222222222222';
const did='33333333-3333-4333-8333-333333333333';
const user={id,sessionId:sid,authVersion:3};
function harness(opts={}){
 const calls=[],releases=[];
 let account=opts.account===undefined?{id,role:'admin',status:'active',auth_version:3,email_verified_at:'2026-10-01'}:opts.account;
 const cap=opts.cap===undefined?{outcome:'ok',account:{auth_version:3,status:'active',email_verified_at:'2026-10-01'}}:opts.cap;
 const client={
  query:async(sql,params)=>{
   calls.push({sql,params});
   if(opts.failSQL && sql.startsWith(opts.failSQL))throw opts.failError||Error('query failed');
   if(sql.includes('FROM public.accounts'))return {rowCount:account?1:0,rows:account?[account]:[]};
   if(sql.includes('basubasa_lock_session_for_share'))return {rowCount:opts.missingSession?0:1,rows:opts.missingSession?[]:[{id:sid}]};
   if(sql.includes('FROM public.basubasa_data_subject_requests'))return {rowCount:opts.dsrStatus===null?0:1,rows:opts.dsrStatus===null?[]:[{id:did,status:opts.dsrStatus||'pending',request_type:opts.dsrRequestType||'erasure',account_id:id}]};
   return {rowCount:1,rows:[]};
  },
  release:e=>releases.push(e)
 };
 return {calls,releases,client,pool:{connect:async()=>client},
  deps:{pool:{connect:async()=>client},user,requestId:did,action:opts.action||'complete',
   note:'Relevant legal explanation',exportReference:null,
   accountLocks:async(_client,ids)=>{calls.push({sql:'LOCK_ACTOR_ACCOUNT',params:ids});},
   capabilityRead:async()=>{calls.push({sql:'SIGNED_SESSION_READ'});return cap;}}
 };
}
test('DSR completion takes ordered account/session locks, then DSR lock, then commits',async()=>{
 const h=harness();const out=await processDsrAdminMutation(h.deps);
 assert.equal(out.status,'completed');
 const sqls=h.calls.map(x=>x.sql);
 const pos=t=>sqls.findIndex(q=>q.includes(t));
 assert.ok(pos('BEGIN')<pos('LOCK_ACTOR_ACCOUNT'));
 assert.ok(pos('LOCK_ACTOR_ACCOUNT')<pos('FROM public.accounts'));
 assert.ok(pos('FROM public.accounts')<pos('basubasa_lock_session_for_share'));
 assert.ok(pos('basubasa_lock_session_for_share')<pos('SIGNED_SESSION_READ'));
 const lock=h.calls.find(c=>c.sql.includes('basubasa_lock_session_for_share'));
 assert.deepEqual(lock.params,[sid,id]);
 assert.match(lock.sql,/SELECT id FROM public\.basubasa_lock_session_for_share/);
 assert.doesNotMatch(lock.sql,/FROM public\.sessions/);
 assert.ok(pos('SIGNED_SESSION_READ')<pos('FROM public.basubasa_data_subject_requests'));
 assert.ok(pos('FROM public.basubasa_data_subject_requests')<pos('UPDATE public.basubasa_data_subject_requests'));
 assert.ok(pos('UPDATE public.basubasa_data_subject_requests')<pos('COMMIT'));
 assert.equal(h.releases.length,1);assert.equal(h.releases[0],undefined);
 assert.equal(sqls.filter(q=>q==='ROLLBACK').length,0);
});
for(const [title,opts] of [
 ['revoked admin role',{account:{id,role:'user',status:'active',auth_version:3,email_verified_at:'2026-10-01'}}],
 ['suspended actor',{account:{id,role:'admin',status:'suspended',auth_version:3,email_verified_at:'2026-10-01'}}],
 ['stale version',{account:{id,role:'admin',status:'active',auth_version:4,email_verified_at:'2026-10-01'}}],
 ['revoked signed session',{cap:{outcome:'invalid'}}],
 ['missing or revoked locked session',{missingSession:true}],
 ['expired email verification',{cap:{outcome:'ok',account:{auth_version:3,status:'active',email_verified_at:null}}}]
])test(`DSR refuses ${title} before reading or changing DSR`,async()=>{
 const h=harness(opts);
 await assert.rejects(processDsrAdminMutation(h.deps),e=>e.status===403);
 const sqls=h.calls.map(c=>c.sql);
 assert.equal(sqls.some(q=>q.includes('FROM public.basubasa_data_subject_requests')),false);
 assert.equal(sqls.filter(q=>q==='ROLLBACK').length,1);
 assert.equal(h.releases.length,1);assert.ok(h.releases[0] instanceof Error);
});
test('DSR conflicting state aborts with 409 and rollback',async()=>{
 const h=harness({dsrStatus:'completed'});
 await assert.rejects(processDsrAdminMutation(h.deps),e=>e.status===409);
 assert.equal(h.calls.some(c=>c.sql.startsWith('UPDATE public.basubasa_data_subject_requests')),false);
 assert.equal(h.calls.filter(c=>c.sql==='ROLLBACK').length,1);
});
test('DSR UPDATE failure propagates and discards client after rollback',async()=>{
 const e=Object.assign(Error('synthetic failure'),{code:'42501'});
 const h=harness({failSQL:'UPDATE public.basubasa_data_subject_requests',failError:e});
 await assert.rejects(processDsrAdminMutation(h.deps),x=>x===e);
 assert.equal(h.calls.filter(c=>c.sql==='ROLLBACK').length,1);
 assert.equal(h.calls.some(c=>c.sql==='COMMIT'),false);
 assert.equal(h.releases[0],e);
});
test('DSR lost COMMIT acknowledgement never retries and discards client',async()=>{
 const e=Error('commit response lost'),h=harness({failSQL:'COMMIT',failError:e});
 await assert.rejects(processDsrAdminMutation(h.deps),x=>x===e);
 assert.equal(h.calls.filter(c=>c.sql==='COMMIT').length,1);
 assert.equal(h.calls.some(c=>c.sql==='ROLLBACK'),false);
 assert.equal(h.releases[0],e);
});
test('DSR failed BEGIN does not attempt rollback',async()=>{
 const e=Error('BEGIN rejected'),h=harness({failSQL:'BEGIN',failError:e});
 await assert.rejects(processDsrAdminMutation(h.deps),x=>x===e);
 assert.equal(h.calls.some(c=>c.sql==='ROLLBACK'),false);
 assert.equal(h.releases[0],e);
});
test('DSR rejection before connecting on invalid actor claims',async()=>{
 const h=harness();let connected=false;
 await assert.rejects(processDsrAdminMutation({...h.deps,user:{id,sessionId:null,authVersion:3},pool:{connect:()=>{connected=true;throw Error('not expected');}}}),e=>e.status===401);
 assert.equal(connected,false);
});
