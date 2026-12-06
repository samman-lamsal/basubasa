'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {verifyAuthenticatedMultipartCandidate}=require('../backend/services/dsrMultipartAuthenticatedReadCandidate');
const {CATEGORY_PLAN}=require('../backend/services/dsrAccountSnapshotV1');
const {SCHEMA}=require('../backend/services/dsrScopedPagedPreview');
const {sealScopedMultipartPreview}=require('../backend/services/dsrScopedEncryptedMultipartPreview');
const accountId='22222222-2222-4222-8222-222222222222';
const requestId='11111111-1111-4111-8111-111111111111';
const user={id:accountId,sessionId:'33333333-3333-4333-8333-333333333333',authVersion:4};
const key='ab'.repeat(32),sha=b=>crypto.createHash('sha256').update(b).digest('hex');
function rows(){
  const manifest={},data=[{id:accountId}];
  for(const [category,plan] of Object.entries(CATEGORY_PLAN))
    manifest[category]={table:plan.table,rows:category==='account'?1:0,
      sha256:sha(Buffer.from(JSON.stringify(category==='account'?data:[])))};
  const plaintext=Buffer.from(JSON.stringify({schema:SCHEMA,requestId,accountId,category:'account',partIndex:0,rows:data}));
  const pkg=sealScopedMultipartPreview({key,preview:{schema:SCHEMA,coverage:'scoped_core_only_not_full',requestId,accountId,
    ready:false,scopeComplete:false,previewOnly:true,manifest,totalRows:1,totalBytes:plaintext.length,
    parts:[{index:0,category:'account',rows:1,bytes:plaintext.length,sha256:sha(plaintext),plaintext}]}});
  plaintext.fill(0);
  return pkg.parts.map(p=>({request_id:requestId,account_id:accountId,format_version:pkg.version,
    preview_only:true,scope_complete:false,export_ready:false,part_count:1,
    encrypted_manifest:pkg.manifest.ciphertext,manifest_nonce:pkg.manifest.nonce,manifest_auth_tag:pkg.manifest.authTag,
    part_index:p.index,part_category:p.category,encrypted_payload:p.ciphertext,part_nonce:p.nonce,part_auth_tag:p.authTag}));
}
function harness(held){
  const calls=[],ticket=Buffer.alloc(32,5);let releases=0,discard;
  const client={async query(sql,args){
    calls.push(sql);
    if(sql.includes('current_user'))return {rowCount:1,rows:[{current_role:'basubasa_dsr_export_reader',login_role:'basubasa_dsr_export_reader'}]};
    if(sql.includes('candidate_lock_session(')){
      assert.deepEqual(args,[user.id,user.sessionId,user.authVersion]);
      return {rowCount:1,rows:[{held}]};
    }
    if(sql.includes('candidate_read(')){const r=rows();return {rowCount:r.length,rows:r};}
    if(sql.includes('candidate_final_live('))return {rowCount:1,rows:[{live:true}]};
    return {rowCount:0,rows:[]};
  },release(error){releases++;discard=error;}};
  return {calls,ticket,releases:()=>releases,discard:()=>discard,
    run:()=>verifyAuthenticatedMultipartCandidate({pool:{connect:async()=>client},user,requestId,ticket,key,
      capabilityRead:async()=>{calls.push('SIGNED_SESSION');return {outcome:'ok',account:{auth_version:4,status:'active',email_verified_at:'synthetic'}};}})};
}
test('denied session lock rolls back before ciphertext, discards once and wipes ticket',async()=>{
  const h=harness(false);await assert.rejects(h.run(),/Session lock denied/);
  assert(!h.calls.some(s=>s.includes('candidate_read(')));
  assert.equal(h.calls.filter(s=>s==='ROLLBACK').length,1);
  assert(!h.calls.includes('COMMIT'));assert.equal(h.releases(),1);
  assert(h.discard() instanceof Error);assert(h.ticket.equals(Buffer.alloc(32)));
});
test('review-only session gateway locks both rows and restricts execution',()=>{
  const sql=fs.readFileSync(path.join(__dirname,'../proposals/DSR_MULTIPART_AUTH_READ_REVIEW_ONLY.sql'),'utf8');
  const gateway=sql.slice(sql.indexOf('CREATE FUNCTION public.basubasa_dsr_multipart_candidate_lock_session'),sql.indexOf('CREATE FUNCTION public.basubasa_dsr_multipart_candidate_read('));
  for(const pattern of [/FOR SHARE OF a,s/,/s\.revoked_at IS NULL/,/s\.expires_at > clock_timestamp\(\)/,
    /session_user\s*<>\s*'basubasa_dsr_export_reader'/,/SECURITY DEFINER SET search_path=pg_catalog,pg_temp/,
    /a\.deletion_requested_at IS NULL/,/a\.deactivated_at IS NULL/,/a\.auth_version=p_version/,
    /REVOKE ALL ON FUNCTION[\s\S]+FROM PUBLIC/])assert.match(gateway,pattern);
});
test('signed verification precedes session lock and ciphertext; final expiry precedes COMMIT',async()=>{
  const h=harness(true),result=await h.run();
  assert.equal(result.downloadApproved,false);
  const index=fragment=>h.calls.findIndex(s=>s.includes(fragment));
  assert(index('SIGNED_SESSION')<index('candidate_lock_session('));
  assert(index('candidate_lock_session(')<index('candidate_read('));
  assert(index('candidate_read(')<h.calls.lastIndexOf('SIGNED_SESSION'));
  assert(h.calls.lastIndexOf('SIGNED_SESSION')<index('candidate_final_live('));
  assert(index('candidate_final_live(')<index('COMMIT'));
  assert(!h.calls.includes('ROLLBACK'));assert.equal(h.releases(),1);assert.equal(h.discard(),undefined);
});
