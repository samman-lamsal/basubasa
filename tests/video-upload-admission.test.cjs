'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const {admitVideoUpload}=require('../backend/services/videoUploadAdmission');
const {readCapability}=require('../backend/services/readCapability');
const {createVideoHttpWorkerAssembly}=require('../review_proposals/r2VideoDedicatedHttpWorkerAssembly_REVIEW_ONLY.cjs');
const actor={id:'b580a659-42bf-4ff9-8ac0-0c6144755cc8',
 sessionId:'b580a659-42bf-4ff9-8ac0-0c6144755cc9',authVersion:2,accountType:'normal'};
const account={account_type:'normal',auth_version:2,status:'active',
 email_verified_at:'2026-01-01T00:00:00Z',suspended_until:null};
const denied=e=>e.code==='VIDEO_UPLOAD_AUTHORIZATION_DENIED';
for(const [name,patch] of [
 ['sessionless',{sessionId:null}],['bad session',{sessionId:'invalid'}],
 ['missing version',{authVersion:undefined}],['negative version',{authVersion:-1}],
 ['fractional version',{authVersion:1.5}],['overflow version',{authVersion:2147483648}],
 ['foreign type',{accountType:'admin'}],['malformed actor',{id:'invalid'}]
])test(`${name} rejected before account query`,async()=>{
 await assert.rejects(admitVideoUpload({}, {...actor,...patch},'reel',()=>assert.fail('query')),denied);
});
for(const [name,patch] of [
 ['suspended',{status:'suspended'}],['restricted',{status:'restricted'}],
 ['banned',{status:'banned'}],['unverified',{email_verified_at:null}],
 ['malformed verification',{email_verified_at:'invalid'}],
 ['stale version',{auth_version:3}],['account type mismatch',{account_type:'anonymous'}],
 ['future suspension',{suspended_until:'2999-01-01T00:00:00Z'}],
 ['malformed suspension',{suspended_until:'invalid'}],
 ['wrong suspension type',{suspended_until:true}],
 ['deactivated',{deactivated_at:'2026-01-01'}],['pending deletion',{deletion_requested_at:'2026-01-01'}]
])test(`${name} cannot proceed to upload`,async()=>{
 await assert.rejects(admitVideoUpload({},actor,'reel',async()=>({outcome:'ok',account:{...account,...patch}})),denied);
});
test('revoked or foreign session fails closed',async()=>{
 await assert.rejects(admitVideoUpload({},actor,'reel',async()=>({outcome:'invalid'})),denied);
});
test('query failure remains an infrastructure error',async()=>{
 const error=Object.assign(Error('synthetic denial'),{code:'42501'});
 await assert.rejects(admitVideoUpload({},actor,'reel',async()=>{throw error;}),e=>e===error);
});
test('principal is snapshotted before async query and cannot be mutated',async()=>{
 const input={...actor};let finish;
 const promise=admitVideoUpload({},input,'reel',async(db,scope)=>{
  assert.equal(Object.isFrozen(scope.user),true);
  await new Promise(resolve=>{finish=resolve;});return {outcome:'ok',account};
 });
 input.id=actor.sessionId;input.authVersion=99;finish();
 const result=await promise;assert.deepEqual(result,actor);assert.equal(Object.isFrozen(result),true);
});
test('anonymous Reel permitted by bound account; anonymous Story still refused',async()=>{
 const user={...actor,accountType:'anonymous'};
 const read=async()=>({outcome:'ok',account:{...account,account_type:'anonymous'}});
 assert.equal((await admitVideoUpload({},user,'reel',read)).accountType,'anonymous');
 await assert.rejects(admitVideoUpload({},user,'story',()=>assert.fail('query')),denied);
});
test('real HMAC capability binds actor session version and account operation; synthetic DB only',async()=>{
 const key=crypto.randomBytes(32).toString('hex');
 const db={async query(sql,params){
  assert.equal(sql,'SELECT public.basubasa_read_capability_v2($1::text,$2::text) AS result');
  const [body,mac]=params;
  assert.equal(mac,crypto.createHmac('sha256',Buffer.from(key,'hex')).update(body).digest('hex'));
  const scope=JSON.parse(body);
  assert.deepEqual(scope.slice(0,5),['basubasa-read-v2','account',actor.id,actor.sessionId,actor.authVersion]);
  return {rowCount:1,rows:[{result:{outcome:'ok',account}}]};
 }};
 const reader=(db,input)=>readCapability(db,{operation:input.operation,
  verifiedClaims:{sub:input.user.id,sessionId:input.user.sessionId,authVersion:input.user.authVersion}},key);
 assert.deepEqual(await admitVideoUpload(db,actor,'reel',reader),actor);
});
test('assembly denial happens before worker borrowing, files or R2',async()=>{
 const forbidden=()=>assert.fail('side effect');
 const assembly=createVideoHttpWorkerAssembly({webPool:{connect:forbidden},loginPool:{connect:forbidden},
  r2:{uploadBuffer:forbidden,headObject:forbidden,getObject:forbidden},
  readAccount:async()=>({outcome:'invalid'})});
 await assert.rejects(assembly.attachReel({principal:actor}),denied);
 await assert.rejects(assembly.attachStory({principal:actor}),denied);
 await assert.rejects(assembly.attachReel({principal:actor,readAccount:()=>({outcome:'ok',account})}),
  e=>e.code==='R2_VIDEO_DEDICATED_WORKER_REQUIRED');
});
