'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const {CATEGORY_PLAN}=require('../backend/services/dsrAccountSnapshotV1');
const {SCHEMA}=require('../backend/services/dsrScopedPagedPreview');
const {sealScopedMultipartPreview}=require('../backend/services/dsrScopedEncryptedMultipartPreview');
const {verifyAuthenticatedMultipartCandidate,READER_LOGIN}=require('../backend/services/dsrMultipartAuthenticatedReadCandidate');
const RID='11111111-1111-4111-8111-111111111111';
const AID='22222222-2222-4222-8222-222222222222';
const SID='33333333-3333-4333-8333-333333333333';
const BAD='44444444-4444-4444-8444-444444444444';
const KEY='de'.repeat(32);
const actor={id:AID,sessionId:SID,authVersion:4};
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
function encryptedRows(postCount=2){
  const manifest={},parts=[];let totalBytes=0,totalRows=0;
  for(const [name,plan] of Object.entries(CATEGORY_PLAN)){
    const rows=name==='account'?[{id:AID}]:name==='posts'?
      Array.from({length:postCount},(_,i)=>({account_id:AID,id:String(i),content:'synthetic row '+i})):[];
    manifest[name]={table:plan.table,rows:rows.length,sha256:sha(Buffer.from(JSON.stringify(rows)))};
    totalRows+=rows.length;
    for(let i=0;i<rows.length;i+=125){
      const slice=rows.slice(i,i+125);
      const plaintext=Buffer.from(JSON.stringify({schema:SCHEMA,requestId:RID,accountId:AID,
        category:name,partIndex:parts.length,rows:slice}));
      parts.push({index:parts.length,category:name,rows:slice.length,
        bytes:plaintext.length,sha256:sha(plaintext),plaintext});
      totalBytes+=plaintext.length;
    }
  }
  const pkg=sealScopedMultipartPreview({key:KEY,preview:{schema:SCHEMA,coverage:'scoped_core_only_not_full',
    requestId:RID,accountId:AID,ready:false,scopeComplete:false,previewOnly:true,
    manifest,parts,totalRows,totalBytes}});
  return pkg.parts.map(p=>({request_id:RID,account_id:AID,format_version:pkg.version,
    preview_only:true,scope_complete:false,export_ready:false,part_count:pkg.parts.length,
    encrypted_manifest:pkg.manifest.ciphertext,manifest_nonce:pkg.manifest.nonce,
    manifest_auth_tag:pkg.manifest.authTag,part_index:p.index,part_category:p.category,
    encrypted_payload:p.ciphertext,part_nonce:p.nonce,part_auth_tag:p.authTag}));
}
function harness({rows=encryptedRows(),role=READER_LOGIN,caps=[true,true],finalLive=true,
  errorOn='',commitError=false,beginError=false}={}){
  const calls=[];let capCalls=0,releaseError=null;
  const client={
    async query(sql,params){
      calls.push({sql,params});
      if(beginError && sql==='BEGIN')throw Error('BEGIN rejected');
      if(commitError && sql==='COMMIT')throw Error('uncertain COMMIT');
      if(errorOn && sql.includes(errorOn))throw Error('synthetic gateway rejected');
      if(sql.includes('current_user AS current_role'))return {rowCount:1,rows:[{current_role:role,login_role:role}]};
      if(sql.includes('candidate_lock_session('))return {rowCount:1,rows:[{held:true}]};
      if(sql.includes('candidate_read('))return {rowCount:rows.length,rows};
      if(sql.includes('candidate_final_live('))return {rowCount:1,rows:[{live:finalLive}]};
      return {rowCount:0,rows:[]};
    },release:(e)=>{releaseError=e||null;}
  };
  const pool={connect:async()=>client};
  const cap=async()=>{const ok=caps[Math.min(capCalls++,caps.length-1)];return ok?
    {outcome:'ok',account:{auth_version:4,status:'active',email_verified_at:'synthetic'}}:
    {outcome:'denied'};};
  const run=(override={})=>verifyAuthenticatedMultipartCandidate({pool,user:actor,
    requestId:RID,ticket:Buffer.alloc(32,17),key:KEY,capabilityRead:cap,...override});
  return {run,calls,capCalls:()=>capCalls,releaseError:()=>releaseError};
}
test('authenticated 3001-post multipart gateway decrypts and verifies without delivering preview',async()=>{
  const h=harness({rows:encryptedRows(3001)});
  const got=await h.run();
  assert.equal(got.verified,true);
  assert.equal(got.previewOnly,true);
  assert.equal(got.ready,false);
  assert.equal(got.downloadApproved,false);
  assert(!Object.hasOwn(got,'plaintext'));
  assert(got.partCount>=25);
  assert.equal(h.capCalls(),2);
  const stmts=h.calls.map(v=>v.sql);
  assert(stmts.indexOf('COMMIT')>stmts.findIndex(s=>s.includes('candidate_final_live(')));
  assert.equal(h.releaseError(),null);
});
test('cross-account request and missing signed session blocked',async()=>{
  const h=harness();
  await assert.rejects(h.run({user:{...actor,id:BAD}}));
  const m=harness();await assert.rejects(m.run({user:{...actor,sessionId:null}}));
  assert(m.calls.length===0);
});
test('wrong database account binding is rejected and rolled back',async()=>{
  const rows=encryptedRows();rows[0]={...rows[0],account_id:BAD};
  const h=harness({rows});await assert.rejects(h.run());
  assert(h.calls.some(c=>c.sql==='ROLLBACK'));
  assert(!h.calls.some(c=>c.sql==='COMMIT'));
});
test('tampered AES-GCM part is rejected before a download or commit',async()=>{
  const rows=encryptedRows();rows[0]={...rows[0],part_auth_tag:Buffer.alloc(16)};
  const h=harness({rows});await assert.rejects(h.run(),/authentication failed/);
  assert(!h.calls.some(c=>c.sql==='COMMIT'));
  assert(h.releaseError() instanceof Error);
});
test('missing part, duplicate ordinal or out-of-order parts fail closed',async()=>{
  for(const rows of [encryptedRows().slice(0,1),(()=>{const r=encryptedRows();r[1]={...r[1],part_index:0};return r;})(),encryptedRows().reverse()]){
    const h=harness({rows});await assert.rejects(h.run());
    assert(!h.calls.some(c=>c.sql==='COMMIT'));
  }
});
test('preview cannot be forged into ready or full export',async()=>{
  for(const changes of [{export_ready:true},{scope_complete:true},{preview_only:false}]){
    const rows=encryptedRows();rows[0]={...rows[0],...changes};
    const h=harness({rows});await assert.rejects(h.run());
  }
});
test('invalid reader role / set role denied before encrypted read',async()=>{
  for(const role of ['socialapp','basubasa_dsr_multipart_candidate_writer']){
    const h=harness({role});await assert.rejects(h.run());
    assert(!h.calls.some(c=>c.sql.includes('candidate_read(')));
  }
});
test('revoked signed session before read and during final authorization fails closed',async()=>{
  for(const caps of [[false],[true,false]]){
    const h=harness({caps});await assert.rejects(h.run());
    assert(!h.calls.some(c=>c.sql==='COMMIT'));
  }
});
test('wall-clock expiry/cancellation final check denies even after decryption',async()=>{
  const h=harness({finalLive:false});await assert.rejects(h.run(),/expired or withdrawn/);
  assert.equal(h.capCalls(),2);
  assert(!h.calls.some(c=>c.sql==='COMMIT'));
});
test('restricted SQL gateway failure rolls back and discards',async()=>{
  const h=harness({errorOn:'candidate_read('});await assert.rejects(h.run());
  assert(h.calls.some(c=>c.sql==='ROLLBACK'));
  assert(h.releaseError() instanceof Error);
});
test('lost COMMIT response discards without retry or rollback',async()=>{
  const h=harness({commitError:true});await assert.rejects(h.run());
  assert.equal(h.calls.filter(c=>c.sql==='COMMIT').length,1);
  assert.equal(h.calls.filter(c=>c.sql==='ROLLBACK').length,0);
  assert(h.releaseError() instanceof Error);
});
test('failed BEGIN never rolls back a nonexistent transaction',async()=>{
  const h=harness({beginError:true});await assert.rejects(h.run());
  assert(!h.calls.some(c=>c.sql==='ROLLBACK'));
  assert(h.releaseError() instanceof Error);
});
test('read ticket is zeroed even after restricted SQL failure',async()=>{
  const ticket=Buffer.alloc(32,89),h=harness({errorOn:'candidate_read('});
  await assert.rejects(h.run({ticket}));
  assert(ticket.equals(Buffer.alloc(32)));
});
test('review-only SQL denies public, direct SELECT and production migration; service has no HTTP route',()=>{
  const sql=fs.readFileSync(path.join(__dirname,'../proposals/DSR_MULTIPART_AUTH_READ_REVIEW_ONLY.sql'),'utf8');
  const service=fs.readFileSync(path.join(__dirname,'../backend/services/dsrMultipartAuthenticatedReadCandidate.js'),'utf8');
  assert.match(sql,/explicit-fresh-disposable-pg18/);
  assert.match(sql,/session_user<>'basubasa_dsr_export_reader'/);
  assert.match(sql,/consumed_at=clock_timestamp\(\)/);
  assert.match(sql,/REVOKE ALL ON FUNCTION/);
  assert.match(sql,/has_any_column_privilege/);
  assert.match(sql,/FOR SHARE/);
  assert(!service.includes('router.get('));
  assert(!service.includes('res.end('));
  assert(!service.includes('downloadApproved:true'));
});
