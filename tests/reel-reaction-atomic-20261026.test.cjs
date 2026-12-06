'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const txRequire=require('node:module').createRequire(require.resolve('../backend/services/accountWriterTransaction'));
const txSource=fs.readFileSync(txRequire.resolve('./accountWriterTransaction'),'utf8');
const policy=require('../backend/services/reelReadPolicy');
const source=fs.readFileSync(require.resolve('../backend/routes/reels'),'utf8').replace(/\r\n/g,'\n');
const route=source.indexOf('router.delete(\n    "/:reelId/reaction",');
const start=source.indexOf('async (req, res) => {',route),end=source.indexOf('\n    }\n);',start);
assert(route>0&&start>route&&end>start);
async function run(fail){
 const calls=[],released=[],original=Error('synthetic failure');
 const pool={query(){throw Error('Unexpected out-of-transaction query');},connect:async()=>({
  query:async(sql,args)=>{calls.push({sql,args});if(sql===fail||(fail==='notification'&&sql.includes('DELETE FROM notifications')))throw original;
   if(sql.includes('FOR NO KEY UPDATE'))return {rowCount:1,rows:[{id:'10000000-0000-4000-8000-000000000001'}]};
   if(sql.includes('basubasa_lock_session_for_share'))return {rowCount:1,rows:[{id:'30000000-0000-4000-8000-000000000003'}]};
   return {rowCount:1,rows:[{likes:2,dislikes:1,account_id:'10000000-0000-4000-8000-000000000001'}]};},release:e=>released.push(e)})};
 const mod={exports:{}};vm.runInNewContext(txSource,{module:mod,require:n=>n==='./readCapability'?{signedRead:async()=>({outcome:'ok',account:{account_type:'normal',auth_version:2,status:'active',email_verified_at:'synthetic'}})}:txRequire(n)});
 const accountWriterTransaction=mod.exports;const a=source.indexOf('async function lockReelInteraction('),z=source.indexOf('\n}\n',a)+2;
 const lockReelInteraction=vm.runInNewContext('('+source.slice(a,z)+')',{authorizedReelReadSQL:policy.authorizedReelReadSQL});
 const handler=vm.runInNewContext('('+source.slice(start,end+'\n    }'.length)+')',{pool,accountWriterTransaction,lockReelInteraction,isUuid:()=>true,logError(){}});
 const res={code:200,status(c){this.code=c;return this;},json(body){this.body=body;assert.equal(calls.at(-1).sql,fail==='notification'?'ROLLBACK':fail==='BEGIN'?'BEGIN':'COMMIT');return this;}};
 await handler({params:{reelId:'20000000-0000-4000-8000-000000000002'},reelMutationOwner:'10000000-0000-4000-8000-000000000001',user:{id:'10000000-0000-4000-8000-000000000001',sessionId:'30000000-0000-4000-8000-000000000003',authVersion:2,accountType:'normal'}},res);
 return {calls,released,res,original};
}
test('actual reaction removal commits reaction, notification and counts together before responding',async()=>{
 const r=await run();assert.equal(r.res.code,200);assert.deepEqual(JSON.parse(JSON.stringify(r.res.body)),{success:true,removed:true,likes:2,dislikes:1});
 assert.equal(r.calls[0].sql,'BEGIN');assert(r.calls.some(x=>x.sql.includes('DELETE FROM reel_reactions')));assert(r.calls.some(x=>x.sql.includes('DELETE FROM notifications')));
 assert.equal(r.calls.at(-1).sql,'COMMIT');assert.deepEqual(r.released,[undefined]);
});
test('notification failure rolls back reaction removal instead of leaving partial social state',async()=>{
 const r=await run('notification');assert.equal(r.res.code,500);assert.equal(r.calls.at(-1).sql,'ROLLBACK');
 assert(!r.calls.some(x=>x.sql==='COMMIT'));assert.deepEqual(r.released,[undefined]);
});
test('uncertain commit and failed begin discard the client without replay',async()=>{
 for(const failure of ['BEGIN','COMMIT']){const r=await run(failure);assert.equal(r.res.code,500);assert.deepEqual(r.released,[r.original]);
  assert(!r.calls.some(x=>x.sql==='ROLLBACK'));assert.equal(r.calls.filter(x=>x.sql===failure).length,1);}
});
