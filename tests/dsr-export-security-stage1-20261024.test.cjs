'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {sealExport,openExport}=require('../backend/services/dsrExportEnvelope');
const {fetchDsrExport}=require('../backend/services/dsrExportDelivery');
const {processDsrAdminMutation}=require('../backend/services/privacyDsrAdminMutation');
const id='11111111-1111-4111-8111-111111111111';
const other='22222222-2222-4222-8222-222222222222';
const sid='33333333-3333-4333-8333-333333333333';
const rid='44444444-4444-4444-8444-444444444444';
const key='11'.repeat(32);
const user={id,sessionId:sid,authVersion:3};
const json=Buffer.from('{"account":"synthetic","data":[]}');
const envelope=sealExport({requestId:rid,accountId:id,plaintext:json,key});
const row={...{
 encrypted_payload:envelope.encryptedPayload, nonce:envelope.nonce, auth_tag:envelope.authTag,
 plaintext_bytes:envelope.plaintextBytes,plaintext_sha256:envelope.plaintextSha256},id:rid};
function delivery(opts={}){
 const calls=[],releases=[];
 const session=opts.cap||{outcome:'ok',account:{auth_version:3,status:'active',email_verified_at:'2026-10-01'}};
 const account=opts.account||{id,status:'active',auth_version:3,email_verified_at:'2026-10-01'};
 const client={
  query:async(sql,params)=>{
    calls.push({sql,params});
    if(opts.fail===sql || (opts.fail && sql.includes(opts.fail)))throw Error('Synthetic query failure');
    if(sql.includes('FROM public.accounts'))return {rowCount:opts.noAccount?0:1,rows:opts.noAccount?[]:[account]};
    if(sql.includes('JOIN public.basubasa_dsr_export_artifacts'))return {rowCount:opts.noArtifact?0:1,rows:opts.noArtifact?[]:[opts.row||row]};
    return {rowCount:1,rows:[]};
  },
  release:e=>releases.push(e)
 };
 return {calls,releases, run:async(u=user)=>fetchDsrExport({pool:{connect:async()=>client},user:u,requestId:rid,
   capabilityRead:async()=>session,accountLocks:async()=>calls.push({sql:'LOCK_ACCOUNT'}),
   open:params=>openExport({...params,key})})};
}
function admin(opts={}){
 const calls=[],releases=[];
 const account={id,role:'admin',status:'active',auth_version:3,email_verified_at:'2026-10-01'};
 const client={query:async(sql,params)=>{
  calls.push({sql,params});
  if(sql.includes('FROM public.accounts'))return {rowCount:1,rows:[account]};
  if(sql.includes('FROM public.basubasa_data_subject_requests'))return {rowCount:1,rows:[{id:rid,account_id:other,status:'pending',request_type:opts.type||'access'}]};
  if(sql.includes('FROM public.basubasa_dsr_export_artifacts'))return {rowCount:opts.noArtifact?0:1,rows:opts.noArtifact?[]:[{request_id:rid}]};
  return {rowCount:1,rows:[]};
 },release:e=>releases.push(e)};
 return {calls,releases,run:(params={})=>processDsrAdminMutation({pool:{connect:async()=>client},user,requestId:rid,action:'complete',note:'reason',
  capabilityRead:async()=>({outcome:'ok',account:{auth_version:3,status:'active',email_verified_at:'2026-10-01'}}),
  accountLocks:async()=>calls.push({sql:'LOCK_ACCOUNT'}),openArtifact:opts.openArtifact||(()=>json),...params})};
}

test('envelope AES-GCM roundtrip bound to account/request',()=>{
 assert.deepEqual(openExport({requestId:rid,accountId:id,artifact:row,key}),json);
});
for(const [name,overrides,accountId,requestId] of [
 ['wrong account',{},other,rid],['wrong request',{},id,other],
 ['tampered ciphertext',{encrypted_payload:Buffer.from(envelope.encryptedPayload).fill(0)},id,rid],
 ['tampered tag',{auth_tag:Buffer.alloc(16)},id,rid],
 ['tampered digest',{plaintext_sha256:'0'.repeat(64)},id,rid],
 ['invalid nonce',{nonce:Buffer.alloc(8)},id,rid],
 ['invalid length',{plaintext_bytes:999999},id,rid]
])test(`export decryption refuses ${name}`,()=>{
 assert.throws(()=>openExport({requestId,accountId,artifact:{...row,...overrides},key}));
});
test('envelope rejects missing key and oversized plaintext',()=>{
 assert.throws(()=>sealExport({requestId:rid,accountId:id,plaintext:json,key:null}));
 assert.throws(()=>sealExport({requestId:rid,accountId:id,plaintext:Buffer.alloc(4194305),key}));
});
test('user account and request ownership are enforced before export is returned',async()=>{
 const h=delivery(); assert.deepEqual(await h.run(),json);
 const stmts=h.calls.map(x=>x.sql);
 assert.ok(stmts.indexOf('LOCK_ACCOUNT')<stmts.findIndex(x=>x.includes('FROM public.accounts')));
 assert.ok(stmts.some(x=>x.includes('d.account_id=$2')&&x.includes('a.account_id=d.account_id')));
 assert.ok(stmts.some(x=>x.includes('a.expires_at > clock_timestamp()')));
 assert.ok(stmts.some(x=>x.includes('d.processed_at > clock_timestamp()')));
 assert.equal(stmts.filter(s=>s==='COMMIT').length,1);
 assert.deepEqual(h.releases,[undefined]);
});
test('expired or missing export does not deliver bytes',async()=>{
 const h=delivery({noArtifact:true});
 await assert.rejects(h.run(),e=>e.status===409);
 assert.equal(h.calls.some(c=>c.sql==='COMMIT'),false);
 assert.equal(h.calls.filter(c=>c.sql==='ROLLBACK').length,1);
});
test('revoked session refuses before querying private artifact',async()=>{
 const h=delivery({cap:{outcome:'invalid'}});
 await assert.rejects(h.run(),e=>e.status===403);
 assert.equal(h.calls.some(c=>c.sql.includes('JOIN public.basubasa_dsr_export_artifacts')),false);
});
test('suspended account refuses before querying private artifact',async()=>{
 const h=delivery({account:{id,status:'suspended',auth_version:3,email_verified_at:'2026-10-01'}});
 await assert.rejects(h.run(),e=>e.status===403);
});
test('missing session fails before connection',async()=>{
 const h=delivery();await assert.rejects(h.run({...user,sessionId:null}),e=>e.status===401);
 assert.equal(h.calls.length,0);
});
test('lost COMMIT ack discards connection and never retries',async()=>{
 const h=delivery({fail:'COMMIT'}); await assert.rejects(h.run());
 assert.equal(h.calls.filter(c=>c.sql==='COMMIT').length,1);
 assert.equal(h.calls.filter(c=>c.sql==='ROLLBACK').length,0);
 assert.ok(h.releases[0] instanceof Error);
});
test('artifact database failure rolls back and discards connection',async()=>{
 const h=delivery({fail:'JOIN public.basubasa_dsr_export_artifacts'}); await assert.rejects(h.run());
 assert.equal(h.calls.filter(c=>c.sql==='ROLLBACK').length,1);
 assert.ok(h.releases[0] instanceof Error);
});
test('admin cannot mark access export completed without real bound artifact',async()=>{
 const h=admin({noArtifact:true});
 await assert.rejects(h.run(),e=>e.status===409);
 assert.equal(h.calls.some(c=>c.sql.includes('UPDATE public.basubasa_data_subject_requests')),false);
 assert.equal(h.calls.filter(c=>c.sql==='ROLLBACK').length,1);
});
test('admin access completion requires artifact tied to request account',async()=>{
 const h=admin(); const r=await h.run();assert.equal(r.status,'completed');
 const art=h.calls.find(c=>c.sql.includes('FROM public.basubasa_dsr_export_artifacts'));
 assert.deepEqual(art.params,[rid,other]);
 assert.ok(art.sql.includes('a.expires_at > clock_timestamp()'));
 assert.ok(h.calls.some(c=>c.sql.includes('export_reference=NULL')));
});
test('admin completion rejects forged ciphertext and preserves pending request',async()=>{
 const h=admin({openArtifact:()=>{throw Error('bad tag')}});
 await assert.rejects(h.run(),e=>e.status===409);
 assert.equal(h.calls.some(c=>c.sql.startsWith('UPDATE public.basubasa_data_subject_requests')),false);
 assert.equal(h.calls.filter(c=>c.sql==='ROLLBACK').length,1);
});
test('admin cannot substitute arbitrary export URL',async()=>{
 const h=admin();await assert.rejects(h.run({exportReference:'https://example.test/private'}),e=>e.status===400);
 assert.equal(h.calls.length,0);
});
test('non-export DSR completion does not require artifact',async()=>{
 const h=admin({type:'erasure',noArtifact:true});const r=await h.run();assert.equal(r.status,'completed');
 assert.equal(h.calls.some(c=>c.sql.includes('FROM public.basubasa_dsr_export_artifacts')),false);
});
test('source contract removes reference leak and fabricated 7-day link',()=>{
 const route=fs.readFileSync(path.join(__dirname,'../backend/routes/privacy.js'),'utf8');
 assert.ok(!route.includes('AS "exportReference"'));
 assert.ok(!route.includes('return res.json({success:true,exportReference:'));
 assert.ok(!route.includes('This export link is time-limited'));
 assert.ok(route.includes("'Content-Disposition':"));
});
test('migration forbids app artifact writes and binds request-owner relationship',()=>{
 const sql=fs.readFileSync(path.join(__dirname,'../backend/migrations/20261024_dsr_export_artifact_envelope.sql'),'utf8');
 assert.match(sql,/FOREIGN KEY \(request_id,account_id\)/);
 assert.match(sql,/GRANT SELECT ON public.basubasa_dsr_export_artifacts TO socialapp/);
 assert.doesNotMatch(sql,/GRANT (INSERT|UPDATE|DELETE|ALL) ON public.basubasa_dsr_export_artifacts TO socialapp/);
 assert.match(sql,/expires_at <= created_at \+ INTERVAL '7 days'/);
});
