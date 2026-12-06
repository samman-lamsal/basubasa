'use strict';
// Offline synthetic transaction tests only. Never opens a DB or R2 connection.
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const path=require('node:path');
const target=process.env.BASUBASA_LEASE_SOURCE_FILE || path.resolve(__dirname,'../backend/services/holdAwareR2Deletion.js');
const ID='11111111-1111-4111-8111-111111111111';
const TOKEN='22222222-2222-4222-8222-222222222222';
function load(){
  const m={exports:{}};
  vm.runInNewContext(fs.readFileSync(target,'utf8'),{
    module:m,exports:m.exports,Buffer,process:{env:{}},
    require:k=>{
      if(k==='node:crypto')return {randomUUID:()=>TOKEN};
      if(k==='./mediaDeletionLeaseProtocol')return {STATES:{SEALED:'sealed',DELETING:'deleting'},change(){throw new Error('No physical I/O allowed')}};
      if(k==='./mediaCleanupStorage')return {validateCleanupTarget(){throw new Error('No physical I/O allowed')}};
      throw new Error('Unexpected require '+k);
    }
  },{filename:target});
  return m.exports;
}
function mock({eligible=false,seal='sealed',updated=1,wrongId=false,wrongState=false,failUpdate=false}={}) {
 const calls=[],state={seal,commits:0,rollbacks:0};let pending=null;
 const client={query:async(sql,args=[])=>{
   const s=String(sql).replace(/\s+/g,' ').trim();calls.push({s,args});
   if(s==='BEGIN')return {};
   if(s==='COMMIT'){state.commits++;if(pending!==null)state.seal=pending;pending=null;return {};}
   if(s==='ROLLBACK'){state.rollbacks++;pending=null;return {};}
   if(s.includes('SELECT media_id, storage_provider, object_key, state, token'))
     return state.seal===null?{rowCount:0,rows:[]}:{rowCount:1,rows:[{media_id:ID,state:state.seal,token:null,storage_provider:'r2',object_key:'safe/test'}]};
   if(s.includes('AS object_owners'))return {rowCount:1,rows:[{object_owners:1,active_hold:!eligible}]};
   if(s.includes("SET state = 'quarantined'")){
     if(failUpdate)throw Object.assign(new Error('synthetic permission rejection'),{code:'42501'});
     if(updated===1)pending='quarantined';
     return {rowCount:updated,rows:updated?[{media_id:wrongId?TOKEN:ID,state:wrongState?'sealed':'quarantined'}]:[]};
   }
   if(s.includes('SELECT id, storage_provider, object_key FROM public.media_assets'))
     return {rowCount:1,rows:[{id:ID,storage_provider:'r2',object_key:'safe/test'}]};
   if(s.includes("SET state = 'deleting'")){
     pending='deleting';return {rowCount:1,rows:[{media_id:ID,token:TOKEN}]};
   }
   throw new Error('Unexpected synthetic SQL: '+s);
 }};
 return {client,calls,state};
}
async function tx(m,fn){
 await m.client.query('BEGIN');
 try{const result=await fn();await m.client.query('COMMIT');return result}
 catch(e){await m.client.query('ROLLBACK');throw e}
}
const service=load();
test('protected media commits quarantined seal, no lease token and no physical I/O',async()=>{
 const m=mock();const r=await tx(m,()=>service.acquireDeletionLease(m.client,ID));
 assert.equal(r.outcome,'INELIGIBLE_QUARANTINED');
 assert.equal(r.leaseToken,null);assert.equal(r.reason,'PROTECTED');
 assert.equal(m.state.seal,'quarantined');assert.equal(m.state.commits,1);assert.equal(m.state.rollbacks,0);
 assert.equal(m.calls.filter(x=>x.s.includes("SET state = 'quarantined'")).length,1);
});
for(const o of [{updated:0},{wrongId:true},{wrongState:true}])
 test('malformed or missing quarantine write receipt fails closed: '+JSON.stringify(o),async()=>{
   const m=mock(o);
   await assert.rejects(tx(m,()=>service.acquireDeletionLease(m.client,ID)),e=>e.code==='DURABLE_QUARANTINE_UNVERIFIED');
   assert.equal(m.state.seal,'sealed');assert.equal(m.state.commits,0);assert.equal(m.state.rollbacks,1);
 });
test('SQL 42501 survives rollback; never supplies a lease',async()=>{
 const m=mock({failUpdate:true});
 await assert.rejects(tx(m,()=>service.acquireDeletionLease(m.client,ID)),e=>e.code==='42501');
 assert.equal(m.state.seal,'sealed');assert.equal(m.state.rollbacks,1);
});
test('missing durable seal cannot become a lease',async()=>{
 const m=mock({seal:null});await assert.rejects(tx(m,()=>service.acquireDeletionLease(m.client,ID)),e=>e.code==='DURABLE_SEAL_REQUIRED');
 assert.equal(m.state.commits,0);assert.equal(m.state.rollbacks,1);
});
test('existing quarantine denies another lease',async()=>{
 const m=mock({seal:'quarantined'});await assert.rejects(tx(m,()=>service.acquireDeletionLease(m.client,ID)),e=>e.code==='MEDIA_HOLD_PRESERVED');
 assert.equal(m.state.commits,0);assert.equal(m.state.rollbacks,1);
});
test('eligible sealed media receives a token-bound lease, never a quarantine result',async()=>{
 const m=mock({eligible:true});const result=await tx(m,()=>service.acquireDeletionLease(m.client,ID));
 assert.equal(result.leaseToken,TOKEN);assert.equal(result.lease.state,'deleting');
 assert.equal(m.state.seal,'deleting');assert.equal(m.state.commits,1);
});
test('physical R2 deletion stays disabled even when a mock adapter exists',async()=>{
 let iocalls=0;
 await assert.rejects(service.executeHoldAwareR2Deletion({
   media:{id:ID},lease:{state:'sealed'},leaseToken:TOKEN,
   storageAdapter:{headObject:async()=>{iocalls++},deleteObject:async()=>{iocalls++}}
 }),e=>e.code==='PHYSICAL_DELETION_DISABLED');
 assert.equal(iocalls,0);
});
