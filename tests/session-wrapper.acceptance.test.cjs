'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const path=require('node:path');
const crypto=require('node:crypto');
const source=fs.readFileSync(path.join(__dirname,'../backend/services/sessionHandlers.js'),'utf8');
const ID='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SID='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SID2='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
function createHarness(outcomes={}){
 const calls=[];let released=0;const discardFlags=[];
 const client={async query(sql){calls.push(sql);if((outcomes.dbFault&&sql==='COMMIT')||outcomes.failSql===sql)throw Error('synthetic database failure');return {rowCount:1,rows:[]}},release(err){released++;discardFlags.push(Boolean(err));if(outcomes.releaseFault)throw Error('synthetic release failure')}};
 const pool={async connect(){calls.push('CONNECT');if(outcomes.connectFault)throw Error('synthetic connection failure');return client}};
 const responses=[];
 const mod={exports:{}};
 const maps={
  '../db':pool,
  'node:crypto':crypto,
  'bcrypt':{compare:async()=>true},
  'jsonwebtoken':{sign:()=> 'signed-token'},
  './safeErrorLog':{logError(){calls.push('GENERIC_LOG')}},
  './sessionCapability':{invoke:async(db,operation,args)=>{calls.push('INVOKE:'+operation);assert(db===client||db===pool);if(outcomes.failInvoke===operation)throw Error('synthetic capability failure');return outcomes[operation]||{outcome:'invalid'}}},
  './accessTokenPolicy':{isUuid:v=>typeof v==='string'&&/^[0-9a-f-]{36}$/i.test(v),ACCESS_TOKEN_ALGORITHM:'HS256'}
 };
 vm.runInNewContext(source,{module:mod,exports:mod.exports,require:specifier=>{if(!(specifier in maps))throw Error('unexpected require '+specifier);return maps[specifier]},process:{env:{JWT_ACCESS_SECRET:'synthetic-not-real',JWT_ACCESS_EXPIRES:'15m'}},console:{error:()=>{calls.push('GENERIC_LOG')}},Buffer,Date,Error,Object,Number,Array,Set,String},{filename:'sessionHandlers.js'});
 const res={status(n){responses.push(n);return this},json(obj){responses.push(JSON.parse(JSON.stringify(obj)));return this}};
 return {handlers:mod.exports,calls,responses,res,released:()=>released,discardFlags};
}
const user={id:ID,sessionId:SID,authVersion:0};
test('session logout has BEGIN, signed routine, COMMIT, release — no client advisory query',async()=>{
 const h=createHarness({logout:{outcome:'ok'}});
 await h.handlers.logout({body:{refreshToken:'opaque-value'}},h.res);
 assert.deepEqual(h.calls,['CONNECT','BEGIN','INVOKE:logout','COMMIT']);
 assert.equal(h.released(),1);assert.deepEqual(h.discardFlags,[false]);assert.equal(h.responses.at(-1).success,true);
});
test('session revoke failure rolls back before release',async()=>{
 const h=createHarness({revoke:{outcome:'not_found'}});
 await h.handlers.revoke({user,params:{sessionId:SID2}},h.res);
 assert.deepEqual(h.calls,['CONNECT','BEGIN','INVOKE:revoke','ROLLBACK']);
 assert.equal(h.released(),1);assert.deepEqual(h.discardFlags,[false]);assert(h.responses.includes(404));
});
test('session listing response uses signed routine without account-row lock SQL',async()=>{
 const h=createHarness({list:{outcome:'ok',sessions:[]}});
 await h.handlers.list({user},h.res);
 assert.deepEqual(h.calls,['CONNECT','BEGIN','INVOKE:list','COMMIT']);
 assert.deepEqual(h.responses.at(-1),{success:true,sessions:[],hasMore:false});
});
test('lost COMMIT acknowledgment never rolls back or retries and discards connection',async()=>{
 const h=createHarness({logout:{outcome:'ok'},dbFault:true});
 await h.handlers.logout({body:{refreshToken:'opaque-value'}},h.res);
 assert.deepEqual(h.calls,['CONNECT','BEGIN','INVOKE:logout','COMMIT','GENERIC_LOG']);
 assert.equal(h.released(),1);assert.deepEqual(h.discardFlags,[true]);assert(h.responses.includes(500));
 assert.deepEqual(h.responses.at(-1),{success:false,error:'Session operation failed'});
});
test('invalid session target rejected before any database connection',async()=>{
 const h=createHarness();await h.handlers.revoke({user,params:{sessionId:'bad'}},h.res);
 assert.deepEqual(h.calls,[]);assert(h.responses.includes(400));
});
test('session wrapper preserves LOGIN signed snapshot flow',async()=>{
 const h=createHarness({lookup:{outcome:'ok',account:{id:ID,password_hash:'synthetic-hash',auth_version:0}},login:{outcome:'ok',sessionId:SID,account:{id:ID,account_type:'normal',email:'a@invalid.example',status:'active',auth_version:0}}});
 await h.handlers.login({body:{email:'A@invalid.example',password:'synthetic'}},h.res);
 assert.deepEqual(h.calls,['INVOKE:lookup','CONNECT','BEGIN','INVOKE:login','COMMIT']);
 assert.equal(h.responses.at(-1).success,true);assert.equal(h.responses.at(-1).accessToken,'signed-token');assert.equal(h.released(),1);
});
test('new session wrapper has no coarse global lock or readiness gate override',()=>{
 assert(!source.includes('commentV2CoordinationGate'));
 assert(!source.includes('pg_advisory_xact_lock'));
 assert(source.includes("const {invoke}=require('./sessionCapability')"));
});

// SEC-06: transaction-client recovery under unexpected failures.
test('failure to BEGIN never attempts rollback and discards client',async()=>{
 const h=createHarness({failSql:'BEGIN'});
 await h.handlers.logout({body:{refreshToken:'opaque-value'}},h.res);
 assert.deepEqual(h.calls,['CONNECT','BEGIN','GENERIC_LOG']);
 assert.deepEqual(h.discardFlags,[true]);assert(h.responses.includes(500));
});
test('invalid signed session result after BEGIN rolls back and discards client',async()=>{
 const h=createHarness({failInvoke:'logout'});
 await h.handlers.logout({body:{refreshToken:'opaque-value'}},h.res);
 assert.deepEqual(h.calls,['CONNECT','BEGIN','INVOKE:logout','ROLLBACK','GENERIC_LOG']);
 assert.deepEqual(h.discardFlags,[true]);
});
test('failed rollback is not retried, bad connection is discarded and error sanitized',async()=>{
 const h=createHarness({revoke:{outcome:'not_found'},failSql:'ROLLBACK'});
 await h.handlers.revoke({user,params:{sessionId:SID2}},h.res);
 assert.deepEqual(h.calls,['CONNECT','BEGIN','INVOKE:revoke','ROLLBACK','GENERIC_LOG']);
 assert.deepEqual(h.discardFlags,[true]);assert(h.responses.includes(500));
 assert.deepEqual(h.responses.at(-1),{success:false,error:'Session operation failed'});
});
test('pool connection failure does not attempt rollback or release',async()=>{
 const h=createHarness({connectFault:true});
 await h.handlers.logout({body:{refreshToken:'opaque-value'}},h.res);
 assert.deepEqual(h.calls,['CONNECT','GENERIC_LOG']);
 assert.equal(h.released(),0);assert(h.responses.includes(500));
});
test('release failure after successful commit does not mask completed response',async()=>{
 const h=createHarness({logout:{outcome:'ok'},releaseFault:true});
 await h.handlers.logout({body:{refreshToken:'opaque-value'}},h.res);
 assert.deepEqual(h.calls,['CONNECT','BEGIN','INVOKE:logout','COMMIT']);
 assert.deepEqual(h.discardFlags,[false]);
 assert.equal(h.responses.at(-1).success,true);
});
test('release failure after uncertain commit preserves sanitized failure',async()=>{
 const h=createHarness({logout:{outcome:'ok'},dbFault:true,releaseFault:true});
 await h.handlers.logout({body:{refreshToken:'opaque-value'}},h.res);
 assert.deepEqual(h.calls,['CONNECT','BEGIN','INVOKE:logout','COMMIT','GENERIC_LOG']);
 assert.deepEqual(h.discardFlags,[true]);
 assert.deepEqual(h.responses.at(-1),{success:false,error:'Session operation failed'});
});
