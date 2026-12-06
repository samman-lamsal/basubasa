'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {run,CASES,waitForBlock,safeError}=require('../tools/attachment-concurrency-cases.cjs');
const db='basubasa_q5g_0123456789abcdef';
function client(pid, database=db, failRollback=false) {
 const calls=[],released=[];
 return {calls,released,async query(sql,args){calls.push({sql,args});if(sql.startsWith('SELECT current_database'))return {rows:[{db:database,pid}]};if(sql==='ROLLBACK'&&failRollback)throw Error('SECRET must not escape');return {rows:[]};},release(error){released.push(error);}};
}
test('requires three dedicated clients',async()=>{const a=client(1);await assert.rejects(run({a,b:a,observer:a}),/THREE_DEDICATED_CLIENTS_REQUIRED/);});
test('rejects non-disposable database before fixture or authorization queries',async()=>{
 const a=client(1,'socialapp_test'),b=client(2),observer=client(3);let invoked=false;
 await assert.rejects(run({a,b,observer,resetAndProof:async()=>{invoked=true;}}),/DISPOSABLE_CONNECTION_BINDING_FAILED/);
 assert.equal(invoked,false);for(const c of [a,b,observer]){assert.equal(c.released.length,1);assert.equal(c.calls.length,2);}
});
test('rejects connections sharing a backend PID',async()=>{await assert.rejects(run({a:client(1),b:client(1),observer:client(3)}),/DISPOSABLE_CONNECTION_BINDING_FAILED/);});
test('rollback failure discards connection and strips diagnostic secrets',async()=>{
 const a=client(1,db,true),b=client(2),observer=client(3);
 await assert.rejects(run({a,b,observer,resetAndProof:async()=>{throw Object.assign(Error('token secret SQL parameters'),{code:'42501'});}}),e=>e.message==='CONCURRENCY_STAGE_FAILED'&&e.code==='42501'&&!e.cause);
 assert.equal(a.released[0].message,'DISCARD_CONNECTION');assert.equal(b.released[0],undefined);
});
test('requires observed PostgreSQL blocker, not elapsed sleep',async()=>{
 let time=0,queries=0;
 const observer={async query(sql,args){queries++;assert.match(sql,/pg_blocking_pids/);assert.deepEqual(args,[11,22]);return {rows:[{blocked:queries===3}]};}};
 await waitForBlock(observer,11,22,()=>false,{now:()=>time,pause:async ms=>{time+=ms;}});
 assert.equal(queries,3);
});
test('a completed waiter cannot masquerade as successful concurrency',async()=>{await assert.rejects(waitForBlock({},1,2,()=>true,{now:()=>0,pause:async()=>{}}),/WAITER_FINISHED_WITHOUT_CONFIRMED_LOCK/);});
test('missing lock fails on bounded deadline',async()=>{
 let time=0;
 await assert.rejects(waitForBlock({query:async()=>({rows:[]})},1,2,()=>false,{now:()=>time,pause:async()=>{time+=1000;}}),/EXPECTED_DATABASE_LOCK_NOT_OBSERVED/);
});
test('sanitized diagnostics retain only SQLSTATE',()=>{
 const e=safeError('DATABASE_FAILURE',Object.assign(Error('password SQL token'),{code:'40P01'}));
 assert.equal(e.code,'40P01');assert.equal(e.cause,undefined);assert.doesNotMatch(e.stack,/password SQL token/);
 assert.equal(safeError('FAILED',{code:'secret text'}).code,undefined);
});
test('suite explicitly includes revocation, suspension, auth-version, commit and rollback races',()=>{
 assert.deepEqual(CASES,['revocation_wins','suspension_wins','auth_version_wins','duplicate_commit_denied','duplicate_rollback_retry','authorization_before_revocation']);
});
