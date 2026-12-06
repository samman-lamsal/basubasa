'use strict';
// These are SYNTHETIC CONTRACT TESTS. They do not invoke PostgreSQL or real HTTP.
const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const api=require('../tools/integrated-evidence-review-20261029/scanner-pg-fault-race.cjs');
const mediaId='11111111-1111-4111-8111-111111111111';
const ownerId='22222222-2222-4222-8222-222222222222';
const incidentId='33333333-3333-4333-8333-333333333333';
function state(flagged=false){return {
 incidents:flagged?[{id:incidentId,media_id:mediaId,target_account_id:ownerId,detected_by:'automated_scan',content_id:mediaId,content_type:'post',status:'urgent'}]:[],
 holds:flagged?[{media_id:mediaId,reason:'child_safety_investigation',expires_at:null}]:[],
 receipts:flagged?[{media_id:mediaId,incident_id:incidentId,owner_account_id:ownerId}]:[],
 job:{media_id:mediaId,status:flagged?'review':'processing',lease_expires_at:null,model_provider:null,model_version:null,result_summary:{}},
 media:{id:mediaId,owner_account_id:ownerId,public_delivery_status:'pending',public_delivery_approved_at:null},
 account:{id:ownerId,status:flagged?'restricted':'active'}
};}
function mock({flagged=false,blockers=[11],tcp=null,version=180006,pids=[10,11,13,12],roles=['lab_setup','lab_scanner','lab_scanner','lab_observer'],db='basubasa_completion_lab'}={}){
 let content=state(flagged),pollCount=0;
 const keys=['setup','scannerA','scannerB','observer'];
 const clients={};
 keys.forEach((k,i)=>{clients[k]={async query(sql,params){
  const q=String(sql);
  if(q.includes('pg_backend_pid()'))return {rows:[{pid:pids[i],tcp,version,role:roles[i],db}],rowCount:1};
  if(q.includes('pg_blocking_pids')){pollCount++;return {rows:[{blockers}],rowCount:1};}
  if(q.includes('basubasa_child_safety_reports'))return {rows:structuredClone(content.incidents)};
  if(q.includes('basubasa_media_cleanup_holds'))return {rows:structuredClone(content.holds)};
  if(q.includes('basubasa_scanner_child_receipts'))return {rows:structuredClone(content.receipts)};
  if(q.includes('public.media_safety_jobs'))return {rows:[structuredClone(content.job)]};
  if(q.includes('public.media_assets'))return {rows:[structuredClone(content.media)]};
  if(q.includes('public.accounts'))return {rows:[structuredClone(content.account)]};
  throw Error('MOCK_UNEXPECTED_SQL:'+q);
 }};});
 return {clients,change:s=>{content=structuredClone(s)},get:()=>content,polls:()=>pollCount};
}
const evidence=()=>({operation:'source_bound_service',sqlEvents:[{role:'lab_scanner',sql_sha256:'e'.repeat(64)}],providerCalls:0,physicalDeletionEnabled:false});
const faultOptions=(m,override={})=>({clients:m.clients,mediaId,faultKind:'incident_insert',
 installFault:async()=>({verified:true,kind:'incident_insert'}),removeFault:async()=>({restored:true}),
 performScan:async()=>{throw Object.assign(Error('denied'),{code:'42501'});},...override});

test('no import-time clients or execution entrypoint',()=>{
 assert.equal(Object.keys(api).length,10);assert.equal(typeof api.assertFaultRollback,'function');
 assert.ok(!require('node:fs').readFileSync(require.resolve('../tools/integrated-evidence-review-20261029/scanner-pg-fault-race.cjs'),'utf8').includes("require('../db')"));
});
test('lab identity and four distinct backend PIDs',async()=>{const m=mock();const roles=await api.verifyLab(m.clients);assert.equal(roles.scannerB.pid,13);});
test('reject TCP',async()=>{await assert.rejects(api.verifyLab(mock({tcp:'127.0.0.1'}).clients),/TCP_NOT_PRIVATE_LAB/);});
test('reject older PG',async()=>{await assert.rejects(api.verifyLab(mock({version:170000}).clients),/POSTGRES_18_REQUIRED/);});
test('reject production-named DB',async()=>{await assert.rejects(api.verifyLab(mock({db:'socialapp'}).clients),/WRONG_DATABASE/);});
test('reject reused PG backend PID',async()=>{await assert.rejects(api.verifyLab(mock({pids:[10,11,11,12]}).clients),/SEPARATE_CONNECTIONS_REQUIRED/);});
test('reject setup role supplied as scanner',async()=>{await assert.rejects(api.verifyLab(mock({roles:['lab_setup','lab_setup','lab_setup','lab_observer']}).clients),/SCANNER_MUST_NOT_BE_SETUP/);});
test('reject different scanner roles',async()=>{await assert.rejects(api.verifyLab(mock({roles:['lab_setup','lab_scanner','lab_intake','lab_observer']}).clients),/SCANNER_ROLE_MISMATCH/);});
test('snapshot reads canonical rows with source-bound media key',async()=>{const r=await api.snapshot(mock().clients.observer,mediaId);assert.equal(r.media.owner_account_id,ownerId);});
test('snapshot refuses forged media ID',async()=>{await assert.rejects(api.snapshot(mock().clients.observer,'../../prod'),/INVALID_CANONICAL_MEDIA_ID/);});
test('preserved requires durable incident, receipt, independent hold and restriction',()=>{const s=state(true);assert.equal(api.preserved(s,mediaId).incidentId,incidentId);});
test('preserved detects missing child hold',()=>{const s=state(true);s.holds=[];assert.throws(()=>api.preserved(s,mediaId),/INDEPENDENT_CHILD_HOLD_MISSING/);});
test('preserved detects mismatched receipt incident',()=>{const s=state(true);s.receipts[0].incident_id=mediaId;assert.throws(()=>api.preserved(s,mediaId),/RECEIPT_INCIDENT_MISMATCH/);});
test('preserved rejects public delivery',()=>{const s=state(true);s.media.public_delivery_status='approved';assert.throws(()=>api.preserved(s,mediaId),/FLAGGED_MEDIA_PUBLIC_DELIVERY/);});
test('fault rollback acknowledges verified real SQLSTATE and restored fault',async()=>{
 const result=await api.assertFaultRollback(faultOptions(mock()));assert.equal(result.sqlstate,'42501');
});
test('fault rollback rejects a no-op fault injector',async()=>{
 await assert.rejects(api.assertFaultRollback(faultOptions(mock(),{installFault:async()=>({verified:false,kind:'incident_insert'})})),/FAULT_INSTALLATION_NOT_VERIFIED/);
});
test('fault rollback rejects success while fault enabled',async()=>{
 await assert.rejects(api.assertFaultRollback(faultOptions(mock(),{performScan:async()=>evidence()})),/SCAN_MUST_FAIL/);
});
test('fault rollback rejects wrong SQLSTATE',async()=>{
 await assert.rejects(api.assertFaultRollback(faultOptions(mock(),{performScan:async()=>{throw Object.assign(Error('oops'),{code:'42P01'});}})),/WRONG_SQLSTATE/);
});
test('fault rollback rejects a committed failed job result',async()=>{
 const m=mock();await assert.rejects(api.assertFaultRollback(faultOptions(m,{performScan:async()=>{const s=m.get();s.job.status='review';m.change(s);throw Object.assign(Error('denied'),{code:'42501'});}})),/FAILED_SCAN_COMMITTED_JOB_RESULT/);
});
test('fault rollback rejects cleanup that has not restored fault',async()=>{
 await assert.rejects(api.assertFaultRollback(faultOptions(mock(),{removeFault:async()=>({restored:false})})),/FAULT_CLEANUP_NOT_VERIFIED/);
});
test('concurrent scan requires at least one actual committed result',async()=>{
 const m=mock();await assert.rejects(api.assertIdempotentConcurrentFindings({clients:m.clients,mediaId,
 performScanA:async()=>{throw Object.assign(Error('lost'),{code:'55P03'})},
 performScanB:async()=>{throw Object.assign(Error('lost'),{code:'55P03'})}}),/NO_TRUSTED_SCANNER_RESULT_COMMITTED/);
});
test('concurrent scan rejects success without real source operation receipt',async()=>{
 const m=mock();await assert.rejects(api.assertIdempotentConcurrentFindings({clients:m.clients,mediaId,
 performScanA:async()=>({ok:true}),performScanB:async()=>({ok:true})}),/REAL_SERVICE_OPERATION_REQUIRED/);
});
test('concurrent results produce exactly one durable child incident and receipt',async()=>{
 const m=mock();const doScan=async()=>{m.change(state(true));return evidence();};
 const r=await api.assertIdempotentConcurrentFindings({clients:m.clients,mediaId,performScanA:doScan,performScanB:doScan,expectedOwner:ownerId});
 assert.equal(r.canonicalIncident,incidentId);assert.equal(r.pids.length,2);
});
test('observed block rejects artificial success with no pg_blocking_pids witness',async()=>{
 await assert.rejects(api.observedBlock(mock({blockers:[]}).clients.observer,13,11,{attempts:1,intervalMs:0}),/NO_REAL_PG_BLOCKING_OBSERVED/);
});
test('observed block accepts exact owner PID only',async()=>{
 const m=mock({blockers:[11]});const r=await api.observedBlock(m.clients.observer,13,11,{attempts:1});assert.equal(r.holderPid,11);
});
test('natural race requires actual source-bound holder operation',async()=>{
 const m=mock();let cleaned=false;await assert.rejects(api.assertNaturalServiceRace({clients:m.clients,mediaId,
 startActualHolder:async()=>({manualLock:true}),startActualContender:async()=>evidence(),
 finishHolder:async()=>evidence(),finishContender:async()=>({transactionFinalized:true}),
 cleanup:async()=>{cleaned=true;return {ownedResourcesCleaned:true};}}),/REAL_SERVICE_OPERATION_REQUIRED/);
 assert.equal(cleaned,true);
});
test('natural race consumes real pg-blocking witness and finalizes transaction',async()=>{
 const m=mock();let release;const pending=new Promise(r=>{release=r;});
 const result=await api.assertNaturalServiceRace({clients:m.clients,mediaId,
 startActualHolder:async()=>evidence(),startActualContender:async()=>{await pending;return evidence();},
 finishHolder:async()=>{release();return evidence();},
 finishContender:async()=>({transactionFinalized:true}),cleanup:async()=>({ownedResourcesCleaned:true})});
 assert.equal(result.proof.holderPid,11);
});
test('NOWAIT race requires exact 55P03',async()=>{
 const m=mock();const r=await api.assertNaturalServiceRace({clients:m.clients,mediaId,expectedOutcome:'nowait',
 startActualHolder:async()=>evidence(),startActualContender:async()=>{throw Object.assign(Error('NOWAIT'),{code:'55P03'});},
 finishHolder:async()=>evidence(),finishContender:async()=>({transactionFinalized:true}),
 cleanup:async()=>({ownedResourcesCleaned:true})});
 assert.equal(r.proof.sqlstate,'55P03');
});
test('publication denied keeps all independent evidence',async()=>{
 const m=mock({flagged:true});const r=await api.assertPublicationStillDenied({clients:m.clients,mediaId,
 attemptRealDelivery:async()=>({denied:true,status:409})});assert.equal(r.case,'PUBLICATION_DENIED');
});
test('publication checker rejects approval',async()=>{
 const m=mock({flagged:true});await assert.rejects(api.assertPublicationStillDenied({clients:m.clients,mediaId,
 attemptRealDelivery:async()=>({denied:false,status:200})}),/FLAGGED_DELIVERY_MUST_BE_DENIED/);
});

test('publication rejects generic network failure as proof of policy denial',async()=>{
 const m=mock({flagged:true});await assert.rejects(api.assertPublicationStillDenied({clients:m.clients,mediaId,
 attemptRealDelivery:async()=>{throw Error('network failed');}}),/REAL_SQLSTATE_REQUIRED/);
});
test('uncertain COMMIT requires disposal and nonpublic evidence state',async()=>{
 const m=mock();const result=await api.assertUncertainCommitFence({clients:m.clients,mediaId,
 performActualScan:async()=>{throw Object.assign(Error('lost'),{code:'08006'});},
 connectionDisposed:async()=>true});assert.equal(result.outcome,'UNCOMMITTED_RESTRICTED');
});
test('uncertain COMMIT rejects retained connection',async()=>{
 const m=mock();await assert.rejects(api.assertUncertainCommitFence({clients:m.clients,mediaId,
 performActualScan:async()=>{throw Object.assign(Error('lost'),{code:'08006'});},
 connectionDisposed:async()=>false}),/UNCERTAIN_CLIENT_NOT_DISCARDED/);
});
test('uncertain COMMIT rejects clearing job without child evidence',async()=>{
 const m=mock();const s=m.get();s.job.status='clear';m.change(s);
 await assert.rejects(api.assertUncertainCommitFence({clients:m.clients,mediaId,
 performActualScan:async()=>{throw Object.assign(Error('lost'),{code:'08006'});},
 connectionDisposed:async()=>true}),/UNCERTAIN_FINDING_CANNOT_BE_CLEARED/);
});
test('canonical ownership drift rejects stale scanner result',async()=>{
 const m=mock();const r=await api.assertCanonicalOwnerDrift({clients:m.clients,mediaId,
 changeOwnerInLab:async()=>{const s=m.get();s.media.owner_account_id='44444444-4444-4444-8444-444444444444';
   m.change(s);return {verifiedCanonicalChange:true,previousOwner:ownerId,newOwner:s.media.owner_account_id};},
 performActualScan:async()=>{throw Object.assign(Error('stale'),{code:'JobLeaseLost'});}});
 assert.equal(r.case,'CANONICAL_OWNER_DRIFT');
});
test('canonical drift rejects unverified identity update',async()=>{
 const m=mock();await assert.rejects(api.assertCanonicalOwnerDrift({clients:m.clients,mediaId,
 changeOwnerInLab:async()=>({verifiedCanonicalChange:false}),performActualScan:async()=>{throw Error('lost')}}),/OWNER_CHANGE_NOT_VERIFIED/);
});
