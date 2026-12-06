'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {randomUUID}=require('node:crypto');
const root=path.resolve(__dirname,'..');
const {scanVideoFrameFindings,finishVideoEvidence}=require(path.join(root,'backend/services/scanVideoFrameFindings.js'));
function scannerModule(){
 const filename=path.join(root,'tools/integrated-evidence-review-20261029/scanner-pg-cases.cjs');
 const module={exports:{}};
 let catalogCalls=0;
 const context={module,exports:module.exports,Buffer,console,require(id){
  if(id==='node:assert/strict')return assert;
  if(id==='node:crypto')return {randomUUID};
  if(id==='../../backend/services/scannerChildSafetyBoundary')return {async assertInstalled(){catalogCalls++;}};
  if(id==='./adapters.cjs')return {async expectCode(){throw Error('MUST_NOT_CALL_LIVE_FAULT_TEST');}};
  throw Error('UNEXPECTED_MODULE:'+id);
 }};
 vm.runInNewContext(fs.readFileSync(filename,'utf8'),context,{filename,timeout:1000});
 return {scannerPgCases:module.exports.scannerPgCases,catalogCalls:()=>catalogCalls};
}
function gateClients({role={},acl={}}={}){
 let writes=0;
 const baseRole={rolsuper:false,rolbypassrls:false,rolcreaterole:false,rolcreatedb:false,rolreplication:false,rolinherit:false,...role};
 const baseAcl={incident_insert:false,hold_insert:false,hold_delete:false,receipt_insert:false,receipt_delete:false,job_status_update:true,job_summary_update:true,...acl};
 const mk=(pid,which)=>({async query(sql){
   if(sql.includes('pg_backend_pid()'))return {rows:[{pid,tcp:null,v:180001}]};
   if(which==='scanner' && sql.includes('FROM pg_roles'))return {rows:[baseRole]};
   if(which==='scanner' && sql.includes('has_table_privilege'))return {rows:[baseAcl]};
   writes++;
   throw Object.assign(Error('CONTROLLED_STOP_BEFORE_DATABASE_WRITES'),{code:'CONTROLLED_STOP'});
 }});
 return {setup:mk(1,'setup'),scanner:mk(2,'scanner'),observer:mk(3,'observer'),writes:()=>writes};
}
test('first child finding is retained and later frames never moderated',async()=>{
 const calls=[];const bytes=[];
 const frames=['frame1','frame2'];
 const result=await scanVideoFrameFindings(frames,{readFrame:async f=>{const b=Buffer.from(f);bytes.push(b);return b;},moderate:async b=>{calls.push(b.toString());return {decision:'review',categories:{'sexual/minors':true}};}});
 assert.deepEqual(result,{frames_scanned:1,review_frame_numbers:[1],triggered_categories:['sexual/minors']});
 assert.deepEqual(calls,['frame1']);assert.ok(bytes[0].every(x=>x===0));
});
test('frame bytes are zeroed after rejected moderation',async()=>{
 const b=Buffer.from('frame');
 await assert.rejects(scanVideoFrameFindings(['a'],{readFrame:async()=>b,moderate:async()=>{throw Error('timeout');}}),/timeout/);
 assert.ok(b.every(x=>x===0));
});
test('cleanup failure preserves child finding even after async reporter resolves',async()=>{
 const summary={triggered_categories:['sexual/minors']};let reported=false;
 await finishVideoEvidence(summary,async()=>{throw Error('cleanup failed')},async()=>{await Promise.resolve();reported=true});
 assert.equal(reported,true);assert.equal(summary.temporary_cleanup_failed,true);
 assert.deepEqual(summary.triggered_categories,['sexual/minors']);
});
test('a rejected async reporter is consumed and does not erase detected child finding',async()=>{
 const summary={triggered_categories:['sexual/minors']};
 await finishVideoEvidence(summary,async()=>{throw Error('cleanup failed')},async()=>{throw Error('async logger failed')});
 assert.deepEqual(summary.triggered_categories,['sexual/minors']);assert.equal(summary.temporary_cleanup_failed,true);
});
test('cleanup failure with no result must still reject',async()=>{
 await assert.rejects(finishVideoEvidence(undefined,async()=>{throw Error('cleanup failed')},async()=>{throw Error('logger') }),/cleanup failed/);
});
test('successful cleanup leaves summary unmodified',async()=>{
 const summary={triggered_categories:[]};
 await finishVideoEvidence(summary,async()=>{},()=>{throw Error('must not log')});
 assert.deepEqual(summary,{triggered_categories:[]});
});
for(const [name,change] of [
 ['superuser scanner', {role:{rolsuper:true}}],
 ['role inheritance scanner', {role:{rolinherit:true}}],
 ['incident insert scanner', {acl:{incident_insert:true}}],
 ['hold delete scanner', {acl:{hold_delete:true}}],
 ['receipt insert scanner', {acl:{receipt_insert:true}}],
 ['scanner missing job status update privilege', {acl:{job_status_update:false}}],
 ['scanner missing result-summary update privilege', {acl:{job_summary_update:false}}],
])test(name+' rejected before synthetic writes',async()=>{
 const clients=gateClients(change);const {scannerPgCases,catalogCalls}=scannerModule();
 await assert.rejects(scannerPgCases({...clients,ownerId:randomUUID()}),/PRIVILEGED_SCANNER_ROLE_REFUSED|SCANNER_DIRECT_EVIDENCE_WRITE_PRIVILEGE_REFUSED/);
 assert.equal(clients.writes(),0);assert.equal(catalogCalls(),0);
});
test('least-privilege scanner passes ACL gate and reaches installed-boundary check',async()=>{
 const clients=gateClients();const {scannerPgCases,catalogCalls}=scannerModule();
 await assert.rejects(scannerPgCases({...clients,ownerId:randomUUID()}),/CONTROLLED_STOP_BEFORE_DATABASE_WRITES/);
 assert.equal(catalogCalls(),1);
 assert.equal(clients.writes(),1);
});
