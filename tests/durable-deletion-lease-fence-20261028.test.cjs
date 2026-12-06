"use strict";
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const crypto = require('node:crypto');

// Offline only: load the source itself while intercepting all non-builtin
// dependencies. Never load DB, R2 adapters, or production credentials.
function loadSource() {
  const file = process.env.BASUBASA_LEASE_SOURCE || path.resolve(__dirname, '../backend/services/holdAwareR2Deletion.js');
  const m = new Module(file, module);
  m.filename = file;
  m.require = (name) => {
    if (name === 'node:crypto') return crypto;
    if (name === './mediaDeletionLeaseProtocol') return { STATES: {}, change() { throw Error('STORAGE_CALL_PROHIBITED'); } };
    if (name === './mediaCleanupStorage') return { validateCleanupTarget() { throw Error('STORAGE_CALL_PROHIBITED'); } };
    throw Error('UNEXPECTED_MODULE_LOAD: ' + name);
  };
  m._compile(fs.readFileSync(file, 'utf8'), file);
  return m.exports;
}
const service = loadSource();
const mediaId = crypto.randomUUID();
const token = crypto.randomUUID();
const staleToken = crypto.randomUUID();
const objectKey = 'test/only.webp';
function db(fn) { const calls=[]; return {calls,async query(sql,args=[]) {calls.push({sql,args});return fn(sql,args,calls);} }; }
function seal() { return {media_id:mediaId,storage_provider:'r2',object_key:objectKey,state:'sealed',token:null}; }
const zero = {rowCount:0,rows:[]};

 test('no in-memory seal fallback when persisted INSERT returns zero rows',async()=>{
   const c=db(()=>zero);
   await assert.rejects(service.createDurableSeal(c,{mediaId,storageProvider:'r2',objectKey}),{code:'DURABLE_SEAL_NOT_ESTABLISHED'});
 });
 test('no in-memory seal fallback when seal table is missing',async()=>{
   const c=db(()=>{const e=Error('missing seal');e.code='42P01';throw e;});
   await assert.rejects(service.createDurableSeal(c,{mediaId,storageProvider:'r2',objectKey}),{code:'42P01'});
 });
 test('existing seal with conflicting key cannot be accepted',async()=>{
   const c=db(()=>({rowCount:1,rows:[{...seal(),object_key:'not-the-current-key'}]}));
   await assert.rejects(service.createDurableSeal(c,{mediaId,storageProvider:'r2',objectKey}),{code:'DURABLE_SEAL_NOT_ESTABLISHED'});
 });
 test('lease acquisition without persisted seal fails closed before eligibility or I/O',async()=>{
   const c=db(()=>zero);
   await assert.rejects(service.acquireDeletionLease(c,mediaId),{code:'DURABLE_SEAL_REQUIRED'});
   assert.equal(c.calls.length,1);
 });
 test('evidence coordinator cannot claim preservation with no deletion seal',async()=>{
   const c=db((sql)=>{
     if (/FROM public\.media_assets/.test(sql)) return {rowCount:1,rows:[{id:mediaId,storage_provider:'r2',object_key:objectKey}]};
     if (/FROM public\.basubasa_media_deletion_seals_v1/.test(sql)) return zero;
     throw Error('unexpected SQL');
   });
   await assert.rejects(service.coordinateEvidenceAdmission(c,mediaId),{code:'DURABLE_SEAL_REQUIRED'});
 });
 for(const [name,fn] of [['success','recordDeletionSuccess'],['uncertain','recordUncertainOutcome']]){
   test(`${name} rejects stale token without modifying queue or jobs`,async()=>{
     const c=db((sql,args)=>{
       if (/UPDATE public\.basubasa_media_deletion_seals_v1/.test(sql)) {
         return args[1]===token ? {rowCount:1,rows:[{media_id:mediaId}]} : zero;
       }
       throw Error('MUST_NOT_TOUCH_QUEUE_ON_TOKEN_CONFLICT');
     });
     await assert.rejects(service[fn](c,mediaId,{leaseToken:staleToken,error:{code:'TEST'},receipt:{confirmedAbsent:true,mediaId,leaseToken:staleToken,outcome:'REMOVED'}}),{code:'DELETION_LEASE_CONFLICT'});
     assert.equal(c.calls.length,1);
     assert.match(c.calls[0].sql,/AND token = \$2/);
     assert.match(c.calls[0].sql,/state = 'deleting'/);
   });
   test(`${name} accepts matching token and updates queue only afterward`,async()=>{
     const c=db((sql,args)=>{
       if (/UPDATE public\.basubasa_media_deletion_seals_v1/.test(sql)) return args[1]===token ? {rowCount:1,rows:[{media_id:mediaId}]} : zero;
       if (/UPDATE public\.basubasa_media_cleanup_queue|UPDATE public\.basubasa_account_media_delete_jobs/.test(sql)) return {rowCount:1,rows:[]};
       throw Error('unexpected SQL');
     });
     const outcome=await service[fn](c,mediaId,{leaseToken:token,error:{code:'TEST'},receipt:{confirmedAbsent:true,mediaId,leaseToken:token,outcome:'REMOVED'}});
     assert.equal(outcome.state,name==='success'?'deleted':'uncertain');
     assert.equal(c.calls.length,3);
   });
 }

test('success requires an internally consistent absence receipt before DB writes',async()=>{
  const c=db(()=>{throw Error('MUST_NOT_WRITE_WITHOUT_RECEIPT');});
  await assert.rejects(service.recordDeletionSuccess(c,mediaId,{leaseToken:token}),{code:'DELETION_ABSENCE_RECEIPT_REQUIRED'});
  assert.equal(c.calls.length,0);
});
test('missing seal schema and denied privileges retain original SQLSTATE for transaction owner',async()=>{
 for(const code of ['42P01','42501'])for(const name of ['coordinateEvidenceAdmission','acquireDeletionLease']){
   const original=Object.assign(Error('synthetic SQL failure'),{code});
   const c=db(sql=>{if(sql.includes('FROM public.media_assets'))return {rowCount:1,rows:[{id:mediaId}]};throw original;});
   await assert.rejects(service[name](c,mediaId),e=>e===original);
   assert(!c.calls.some(x=>/^\s*UPDATE/.test(x.sql)));
 }
});
test('suppressed quarantine and uncertainty updates cannot claim durable admission',async()=>{
 for(const state of ['sealed','deleting']){
  const c=db(sql=>{
   if(sql.includes('FROM public.media_assets'))return {rowCount:1,rows:[{id:mediaId}]};
   if(sql.includes('SELECT media_id'))return {rowCount:1,rows:[{...seal(),state}]};
   return zero;
  });
  await assert.rejects(service.coordinateEvidenceAdmission(c,mediaId),{code:state==='sealed'?'EVIDENCE_QUARANTINE_MISSING':'EVIDENCE_UNCERTAINTY_MISSING'});
 }
});
test('a database quarantine never attests physical bytes',async()=>{
 const c=db(sql=>sql.includes('FROM public.media_assets')?{rowCount:1,rows:[{id:mediaId}]}:
   {rowCount:1,rows:[{...seal(),state:'quarantined'}]});
 const r=await service.coordinateEvidenceAdmission(c,mediaId);
 assert.equal(r.quarantined,true);assert.equal(r.preserved,false);assert.equal(r.physicalPreservationVerified,false);
});
