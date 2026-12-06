'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const root=path.resolve(__dirname,'..');
const src=fs.readFileSync(path.join(root,'backend/services/adminMutationAuthorization.js'),'utf8');
const artifact={exports:{}};
const fn=vm.runInNewContext('(function(require,module,exports){'+src+'\n})',{});
fn((id)=>{if(id==='./accountScopedCoordination')return {acquireAccountScopedLocks:async()=>{}};
  if(id==='./readCapability')return {signedRead:async()=>({outcome:'ok'})};
  throw Error('Unexpected module '+id);},artifact,artifact.exports);
const {lockAdminSession}=artifact.exports;
const sessionId='22222222-2222-4222-8222-222222222222',accountId='11111111-1111-4111-8111-111111111111';
for(const [name,answer,pass] of [
 ['session exists',{rowCount:1,rows:[{id:sessionId}]},true],
 ['revoked or expired',{rowCount:0,rows:[]},false],
 ['unexpected duplicate',{rowCount:2,rows:[{id:sessionId},{id:sessionId}]},false]
])test('SEC-06 gateway: '+name,async()=>{
 let count=0;const client={query:async(sql,args)=>{
  count++;assert.match(sql,/basubasa_lock_session_for_share\(\$1::uuid,\$2::uuid\)/);
  assert.doesNotMatch(sql,/FROM public\.sessions/);
  assert.deepEqual(Array.from(args),[sessionId,accountId]);return answer;}};
 const call=lockAdminSession(client,{id:accountId,sessionId});
 if(pass)await call;else await assert.rejects(call,e=>e.status===403);
 assert.equal(count,1);
});
