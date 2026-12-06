'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const tx=require('../backend/services/accountWriterTransaction');
const A='10000000-0000-4000-8000-000000000001',S='20000000-0000-4000-8000-000000000002';
async function run(fault={}){
 const calls=[],released=[];let checks=0,handler,connected=0;
 const original=Object.assign(Error('synthetic failure'),{code:'ECONNRESET'});
 const pool={connect:async()=>{connected++;return {query:async(sql,args)=>{
  calls.push({sql,args});
  if(sql===fault.at)throw original;
  if(sql.startsWith('SELECT id FROM accounts'))return {rowCount:fault.accountDenied?0:1};
  if(sql.includes('basubasa_lock_session_for_share'))return {rowCount:fault.sessionDenied?0:1};
  if(sql.startsWith('UPDATE normal_profiles'))return {rowCount:fault.noProfile?0:1,rows:[{is_private:false}]};
  return {rowCount:2,rows:[]};
 },release:e=>released.push(e)};}};
 const pass=()=>{},router={get(){},delete(){},patch(route,...handlers){if(route==='/privacy')handler=handlers.at(-1);}};
 const module={exports:{}};
 vm.runInNewContext(fs.readFileSync(require.resolve('../backend/routes/accountSettings'),'utf8'),{module,process:{env:{}},require(name){
  if(name==='express')return {Router:()=>router};if(name==='../db')return pool;
  if(name==='../services/accountWriterTransaction')return tx;
  if(name==='../services/readCapability')return {signedRead:async(client,input)=>{checks++;assert.equal(input.user.id,A);return {outcome:(fault.expire&&checks===2)?'invalid':'ok'};}};
  if(name==='../services/safeErrorLog')return {logError(){}};
  if(name==='../services/sessionHandlers')return {list:pass,revoke:pass};
  if(name==='../services/agePolicy')return {};
  if(name.startsWith('../middleware/'))return pass;
  throw Error('Unexpected dependency '+name);
 }});
 const res={code:200,set(){},status(n){this.code=n;return this;},json(body){this.body=body;return this;}};
 await handler({body:{isPrivate:fault.desired??false},user:{id:A,sessionId:S,authVersion:2,accountType:'normal'}},res);
 return {calls,released,checks,res,original,connected};
}
test('privacy mutation holds account then exact session lock and rechecks before commit',async()=>{
 const r=await run();assert.equal(r.res.code,200);assert.equal(r.res.body.isPrivate,false);assert.equal(r.res.body.canceledRequests,2);
 assert.equal(r.checks,2);assert.equal(r.released.length,1);assert.equal(r.released[0],undefined);
 assert.equal(r.calls[0].sql,'BEGIN');assert.match(r.calls[1].sql,/auth_version=\$2/);
 assert.deepEqual(Array.from(r.calls[2].args),[S,A]);assert.equal(r.calls.at(-1).sql,'COMMIT');
});
test('revoked session and account lifecycle denial cause rollback before writes',async()=>{
 for(const fault of [{sessionDenied:true},{accountDenied:true}]){
  const r=await run(fault);assert.equal(r.res.code,401);assert(!r.calls.some(x=>x.sql.startsWith('UPDATE')));
  assert.equal(r.calls.at(-1).sql,'ROLLBACK');assert.equal(r.released.length,1);
 }
});
test('wall-clock session expiry rolls back profile and follow-request changes',async()=>{
 const r=await run({expire:true});assert.equal(r.res.code,401);assert(r.calls.some(x=>x.sql.startsWith('DELETE')));
 assert.equal(r.calls.at(-1).sql,'ROLLBACK');assert(!r.calls.some(x=>x.sql==='COMMIT'));
});
test('uncertain commit and failed begin discard exactly once without replay or rollback',async()=>{
 for(const at of ['BEGIN','COMMIT']){const r=await run({at});assert.equal(r.res.code,500);
  assert.deepEqual(r.released,[r.original]);assert.equal(r.calls.filter(x=>x.sql===at).length,1);assert(!r.calls.some(x=>x.sql==='ROLLBACK'));}
});
test('private activation remains disabled and profile absence rolls back cleanly',async()=>{
 const closed=await run({desired:true});assert.equal(closed.res.code,409);assert.equal(closed.connected,0);
 const missing=await run({noProfile:true});assert.equal(missing.res.code,404);assert.equal(missing.calls.at(-1).sql,'ROLLBACK');
});
