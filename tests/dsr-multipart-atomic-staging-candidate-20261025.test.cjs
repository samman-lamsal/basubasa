'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const {CATEGORY_PLAN}=require('../backend/services/dsrAccountSnapshotV1');
const {SCHEMA}=require('../backend/services/dsrScopedPagedPreview');
const {sealScopedMultipartPreview}=require('../backend/services/dsrScopedEncryptedMultipartPreview');
const {stageScopedMultipartCandidate,WORKER_LOGIN}=require('../backend/services/dsrMultipartAtomicStagingCandidate');
const RID='11111111-1111-4111-8111-111111111111';
const AID='22222222-2222-4222-8222-222222222222';
const KEY='de'.repeat(32);
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
function packaged(postCount=2){
  const manifest={},parts=[];let totalBytes=0,totalRows=0;
  for(const [name,plan] of Object.entries(CATEGORY_PLAN)){
    let rows=name==='account'?[{id:AID}]:name==='posts'?Array.from({length:postCount},(_,i)=>({account_id:AID,id:String(i),text:'row '+i})):[];
    manifest[name]={table:plan.table,rows:rows.length,sha256:sha(Buffer.from(JSON.stringify(rows)))};
    totalRows+=rows.length;
    for(let i=0;i<rows.length;i+=125){
      const slice=rows.slice(i,i+125);
      const plaintext=Buffer.from(JSON.stringify({schema:SCHEMA,requestId:RID,accountId:AID,
        category:name,partIndex:parts.length,rows:slice}));
      parts.push({index:parts.length,category:name,rows:slice.length,bytes:plaintext.length,
        sha256:sha(plaintext),plaintext});totalBytes+=plaintext.length;
    }
  }
  return sealScopedMultipartPreview({key:KEY,preview:{schema:SCHEMA,coverage:'scoped_core_only_not_full',
    requestId:RID,accountId:AID,ready:false,scopeComplete:false,previewOnly:true,
    manifest,parts,totalRows,totalBytes}});
}
function mock({role=WORKER_LOGIN,failAt='',badResult='',failCommit=false,failBegin=false}={}){
  const calls=[];let released=null;
  const client={
    query:async(sql,params)=>{
      calls.push({sql,params});
      if(failBegin&&sql==='BEGIN')throw new Error('begin denied');
      if(failCommit&&sql==='COMMIT')throw new Error('indeterminate commit');
      if(failAt && sql.includes(failAt))throw new Error('forced gateway failure');
      if(sql.includes('current_user AS current_role'))
        return {rowCount:1,rows:[{current_role:role,login_role:role}]};
      if(sql.includes(' AS accepted'))return {rowCount:1,rows:[{accepted:badResult&&sql.includes(badResult)?AID:RID}]};
      return {rowCount:0,rows:[]};
    },
    release:(error)=>{released=error||null;}
  };
  return {pool:{connect:async()=>client},calls,releaseError:()=>released};
}
const params=package_=>({pool:package_.pool,package:package_.pkg||packaged(),requestId:RID,accountId:AID,key:KEY});
test('valid encrypted preview stages all parts in one restricted transaction',async()=>{
  const m=mock();const pkg=packaged();const result=await stageScopedMultipartCandidate(params({pool:m.pool,pkg}));
  assert.deepEqual(result,{staged:true,requestId:RID,accountId:AID,previewOnly:true,ready:false,partCount:pkg.parts.length});
  assert.equal(m.calls.filter(c=>c.sql==='BEGIN').length,1);
  assert.equal(m.calls.filter(c=>c.sql.includes('candidate_add_part(')).length,pkg.parts.length);
  assert.equal(m.calls.filter(c=>c.sql.includes('candidate_finish(')).length,1);
  assert.equal(m.calls.at(-1).sql,'COMMIT');assert.equal(m.releaseError(),null);
});
test('3001 posts create bounded, complete atomic write sequence',async()=>{
  const m=mock(),pkg=packaged(3001);
  await stageScopedMultipartCandidate(params({pool:m.pool,pkg}));
  assert(pkg.parts.length>=25);
  assert.equal(m.calls.filter(c=>c.sql.includes('candidate_add_part(')).length,pkg.parts.length);
});
test('tampered ciphertext is refused before opening database connection',async()=>{
  const pkg=packaged();pkg.parts[0].ciphertext=Buffer.from(pkg.parts[0].ciphertext);pkg.parts[0].ciphertext[0]^=1;
  let connected=false;await assert.rejects(stageScopedMultipartCandidate({pool:{connect:async()=>{connected=true;}},package:pkg,
    requestId:RID,accountId:AID,key:KEY}));assert.equal(connected,false);
});
test('wrong request or account identity cannot stage',async()=>{
  const m=mock(),pkg=packaged();
  await assert.rejects(stageScopedMultipartCandidate({...params({pool:m.pool,pkg}),requestId:AID}));
  await assert.rejects(stageScopedMultipartCandidate({...params({pool:m.pool,pkg}),accountId:RID}));
  assert.equal(m.calls.length,0);
});
test('full-export status cannot be promoted by caller',async()=>{
  const m=mock(),pkg=packaged();pkg.ready=true;
  await assert.rejects(stageScopedMultipartCandidate(params({pool:m.pool,pkg})));
  assert.equal(m.calls.length,0);
});
test('dedicated current_user AND session_user required',async()=>{
  const m=mock({role:'socialapp'});
  await assert.rejects(stageScopedMultipartCandidate(params({pool:m.pool})));
  assert(m.calls.some(c=>c.sql==='ROLLBACK'));
  assert(m.releaseError() instanceof Error);
});
test('part insertion failure rolls back the whole staging transaction',async()=>{
  const m=mock({failAt:'candidate_add_part('});
  await assert.rejects(stageScopedMultipartCandidate(params({pool:m.pool})));
  assert(m.calls.some(c=>c.sql==='ROLLBACK'));
  assert(!m.calls.some(c=>c.sql==='COMMIT'));
  assert(m.releaseError() instanceof Error);
});
test('incorrect gateway response rolls back instead of committing',async()=>{
  const m=mock({badResult:'candidate_finish('});
  await assert.rejects(stageScopedMultipartCandidate(params({pool:m.pool})));
  assert(m.calls.some(c=>c.sql==='ROLLBACK'));
  assert(!m.calls.some(c=>c.sql==='COMMIT'));
});
test('uncertain COMMIT discards connection without retry or rollback',async()=>{
  const m=mock({failCommit:true});
  await assert.rejects(stageScopedMultipartCandidate(params({pool:m.pool})));
  assert.equal(m.calls.filter(c=>c.sql==='COMMIT').length,1);
  assert.equal(m.calls.filter(c=>c.sql==='ROLLBACK').length,0);
  assert(m.releaseError() instanceof Error);
});
test('failed BEGIN discards connection without pretending a transaction began',async()=>{
  const m=mock({failBegin:true});
  await assert.rejects(stageScopedMultipartCandidate(params({pool:m.pool})));
  assert.equal(m.calls.filter(c=>c.sql==='ROLLBACK').length,0);
  assert(m.releaseError() instanceof Error);
});
test('candidate sends only restricted gateway calls, never direct subject queries',async()=>{
  const m=mock();await stageScopedMultipartCandidate(params({pool:m.pool}));
  assert(!m.calls.some(c=>/\b(INSERT|UPDATE|DELETE|SELECT\s+\*)\s+(INTO\s+|FROM\s+)?public\./i.test(c.sql)));
  assert(m.calls.some(c=>c.sql.includes('candidate_begin(')));
  assert(m.calls.some(c=>c.sql.includes('candidate_finish(')));
});
test('SQL proposal cannot enable export_ready, stage4 writer, or API routes',()=>{
  const sql=fs.readFileSync(path.join(__dirname,'../proposals/DSR_MULTIPART_ATOMIC_WRITER_REVIEW_ONLY.sql'),'utf8');
  const code=fs.readFileSync(path.join(__dirname,'../backend/services/dsrMultipartAtomicStagingCandidate.js'),'utf8');
  assert.match(sql,/REVOKE ALL ON FUNCTION/);
  assert.match(sql,/session_user <> 'basubasa_dsr_multipart_candidate_writer'/);
  assert.match(sql,/export_ready,\s*\n\s*encrypted_manifest/);
  assert(!/export_ready\s*=\s*true/i.test(sql));
  assert(!code.includes('stageApprovedDsrExport('));
  assert(!code.includes('app.post('));
});
