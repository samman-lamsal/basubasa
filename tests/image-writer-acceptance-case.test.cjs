'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {runCase,DENIALS,SNAPSHOT}=require('../tools/image-writer-acceptance-case.cjs');
const db='basubasa_q5g_0123456789abcdef',id=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
function harness(options={}){
 let attached=false,pending=false,seen=false;const calls=[],releases=[];
 const input={principal:{id:id(1),sessionId:id(2),accountType:'normal',authVersion:3},attempt:{attemptId:id(3),mediaId:id(4),ownerAccountId:id(1),kind:'images',contentType:'image/webp',key:`posts/images/${id(4)}.webp`,expectedBytes:123,expectedSha256:'a'.repeat(64)},purpose:'post_image',width:320,height:240};
 const error=code=>Object.assign(Error('SECRET_PROOF_MUST_NOT_ESCAPE'),{code});
 const caller={release:b=>releases.push(['caller',b]),query:async(sql,params)=>{
  calls.push({sql,params});
  if(sql.startsWith('SELECT current_database'))return {rows:[{db,role:options.foreignRole?'wrong':`${db}_image_caller`,pid:10}]};
  if(DENIALS.includes(sql)){if(options.allowDirect)return {rows:[]};throw error(options.denialCode||'42501');}
  if(sql==='ROLLBACK'){if(options.rollbackFails)throw error('08006');pending=false;return {};}
  if(sql==='COMMIT'){if(options.commitFails)throw error('08006');attached=pending;pending=false;return {};}
  if(sql.includes('basubasa_attach_image_session_review_v1')){
   if(options.writeFails)throw error('40001');
   if(seen&&attached)throw error('42501');seen=true;pending=true;
   return {rowCount:1,rows:[{media:{id:id(4),owner_account_id:id(1),object_key:input.attempt.key,storage_provider:'r2',media_type:'image',mime_type:'image/webp',purpose:'post',size_bytes:123,width:320,height:240,status:'ready',public_delivery_status:'pending',public_delivery_approved_at:null}}]};
  }return {};
 }};
 const observer={release:b=>releases.push(['observer',b]),query:async(sql)=>{
  if(sql.startsWith('SELECT current_database'))return {rows:[{db,pid:11}]};
  assert.equal(sql,SNAPSHOT);const n=attached?1:0;return {rows:[{media:n,ledger:n,jobs:options.missingJob?0:n,journal:attached?'attached':'verified'}]};
 }};
 return {args:{caller,observer,database:db,runtimeRole:`${db}_image_caller`,input,key:'b'.repeat(64),now:()=>1800000000000},calls,releases};
}
for(const mode of ['commit','rollback','replay'])test(`synthetic engine ${mode}: checks atomic rows and six direct denials`,async()=>{
 const h=harness(),r=await runCase({...h.args,mode});assert.equal(r.status,'PASS');assert.equal(r.directDenials,6);assert.equal(r.deliveryApproved,false);
 assert.deepEqual(h.releases,[['caller',false],['observer',false]]);
 const writes=h.calls.filter(c=>c.sql.includes('basubasa_attach_image_session_review_v1'));
 assert.equal(writes.length,mode==='replay'?2:1);if(mode==='replay')assert.deepEqual(writes[0].params,writes[1].params);
});
test('unexpected role or direct grant cannot pass',async()=>{
 for(const options of [{foreignRole:true},{allowDirect:true},{denialCode:'42P01'}]){
  const h=harness(options);await assert.rejects(runCase(h.args),/IMAGE_CASE_/);
  assert.equal(h.calls.filter(c=>c.sql.includes('basubasa_attach_image_session_review_v1')).length,0);
 }
});
test('missing safety job after commit fails atomic acceptance',async()=>{
 const h=harness({missingJob:true});await assert.rejects(runCase(h.args),/COMMITTED_STATE_FAILED/);
});
test('uncertain COMMIT discards connection without replay or leaking parameters',async()=>{
 const h=harness({commitFails:true});await assert.rejects(runCase(h.args),e=>e.message==='IMAGE_CASE_COMMIT_FAILED'&&e.code==='08006'&&!JSON.stringify(e).includes('SECRET'));
 assert.deepEqual(h.releases[0],['caller',true]);assert.equal(h.calls.filter(c=>c.sql==='COMMIT').length,1);
 assert.equal(h.calls.filter(c=>c.sql.includes('basubasa_attach_image_session_review_v1')).length,1);
});
test('rollback failure discards connection and does not claim acceptance',async()=>{
 const h=harness({rollbackFails:true});await assert.rejects(runCase(h.args),/IMAGE_CASE_/);assert.deepEqual(h.releases[0],['caller',true]);
});
test('serialization failures are errors, not expected authorization denials',async()=>{
 const h=harness({writeFails:true});await assert.rejects(runCase(h.args),e=>e.code==='40001'&&e.message==='IMAGE_CASE_WRITE_FAILED');
 assert.equal(h.calls.at(-1).sql,'ROLLBACK');
});
test('non-clone targets refuse before any query',async()=>{
 const h=harness();await assert.rejects(runCase({...h.args,database:'socialapp_test'}),/INVALID_CLONE_CASE/);assert.equal(h.calls.length,0);
});
