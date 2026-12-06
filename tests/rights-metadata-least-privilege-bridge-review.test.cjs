'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const sourceRoot=path.resolve(__dirname,'..');
const sql=fs.readFileSync(path.join(sourceRoot,'review_proposals/20261017_metadata_rights_least_privilege_bridge_REVIEW_ONLY.sql'),'utf8');
const signer=require('../review_proposals/rightsMetadataWriteCapabilitySigner_REVIEW_ONLY.cjs');
const SECRET='a'.repeat(64);
const actor={id:crypto.randomUUID(),sessionId:crypto.randomUUID(),authVersion:3};
const notice=()=>({targetType:'post',targetId:crypto.randomUUID(),legalName:'Synthetic Copyright Owner',
 workDescription:'Synthetic content rights statement with sufficient information.',
 rightsExplanation:'Synthetic complaint states that a specific work is protected by copyright.',
 signature:'Synthetic Copyright Owner',goodFaith:true,accuracy:true});

test('rights signer uses independent domain-tagged 30-second HMAC envelope',()=>{
 const result=signer.signMetadataRightsWrite(actor,notice(),SECRET,1760700000000);
 const body=JSON.parse(result.body);
 assert.equal(body[0],'basubasa-rights-write-v1');
 assert.equal(body[1],actor.id);assert.equal(body[2],actor.sessionId);
 assert.equal(body[3],actor.authVersion);assert.equal(body.length,15);
 assert.equal(body[14],1760700000+30);
 assert.equal(result.signature,crypto.createHmac('sha256',Buffer.from(SECRET,'hex')).update(result.body).digest('hex'));
});
test('rights write envelope is not a signed-read envelope and binds the actor',()=>{
 const signed=signer.signMetadataRightsWrite(actor,notice(),SECRET);
 assert.notEqual(JSON.parse(signed.body)[0],'basubasa-read-v2');
 assert.equal(JSON.parse(signed.body)[1],actor.id);
 assert.equal(JSON.parse(signed.body)[2],actor.sessionId);
});
test('rights signer never accepts unverified or incomplete session information',()=>{
 for(const unsafe of [null,{}, {id:actor.id,sessionId:actor.sessionId},
  {...actor,sessionId:'invalid'}, {...actor,authVersion:-1}]){
   assert.throws(()=>signer.signMetadataRightsWrite(unsafe,notice(),SECRET));
 }
});
test('rights signer requires independent 32-byte hexadecimal secret',()=>{
 for(const bad of ['',null,'xyz','A'.repeat(64),'00'.repeat(30)]){
  assert.throws(()=>signer.signMetadataRightsWrite(actor,notice(),bad));
 }
});
test('rights signer refuses malformed notices and forged claimant account parameters',()=>{
 for(const body of [{...notice(),goodFaith:false},{...notice(),targetId:'bad'},
   {...notice(),accountId:crypto.randomUUID()}, {...notice(),evidenceUrl:'http://localhost/'}]){
  assert.throws(()=>signer.signMetadataRightsWrite(actor,body,SECRET));
 }
});
test('rights signer bounds payload size and generates fresh request nonce',()=>{
 const n=notice(); n.rightsExplanation='x'.repeat(3000);n.workDescription='y'.repeat(2000);
 const first=signer.signMetadataRightsWrite(actor,n,SECRET);
 const second=signer.signMetadataRightsWrite(actor,n,SECRET);
 assert.notEqual(JSON.parse(first.body)[13],JSON.parse(second.body)[13]);
 assert.ok(Buffer.byteLength(first.body)<=8192);
});
test('bridge single statement returns only non-PII metadata-only success',async()=>{
 let statement,values;
 const pool={async query(sql,params){statement=sql;values=params;return {rowCount:1,rows:[{result:{outcome:'accepted',
  receipt:crypto.randomUUID(),mediaPreserved:false,storagePresence:'not_verified'}}]};}};
 const res=await signer.submitMetadataRightsViaCapability(pool,actor,notice(),SECRET);
 assert.equal(res.http,202);assert.equal(res.metadataOnly,true);assert.equal(res.mediaPreserved,false);
 assert.equal(res.storagePresence,'not_verified');
 assert.match(statement,/SELECT public\.basubasa_metadata_rights_write_capability_v1\(\$1::text,\$2::text\)/);
 assert.equal(values.length,2);assert.equal(typeof values[0],'string');
});
test('bridge refuses receipt with fabricated preservation or malformed outcome',async()=>{
 for(const result of [{outcome:'accepted',receipt:crypto.randomUUID(),mediaPreserved:true,storagePresence:'not_verified'},
   {outcome:'accepted',receipt:'x',mediaPreserved:false,storagePresence:'not_verified'},
   {outcome:'unapproved'}]){
  await assert.rejects(()=>signer.submitMetadataRightsViaCapability({query:async()=>({rowCount:1,rows:[{result}]})},actor,notice(),SECRET));
 }
});
test('bridge sanitizes denied outcome into HTTP codes without leaking declarations',async()=>{
 for(const [outcome,status] of [['quota',429],['duplicate',409],['retainable',409],['own_content',403],['invalid',403],['unavailable',503]]){
  const reply=await signer.submitMetadataRightsViaCapability({query:async()=>({rowCount:1,rows:[{result:{outcome}}]})},actor,notice(),SECRET);
  assert.equal(reply.http,status);assert.equal(reply.rollback,true);assert.equal(reply.reason,'Rights intake refused');
 }
});
test('SQL is explicitly not a migration and grants web runtime only EXECUTE',()=>{
 assert.match(sql,/REVIEW ONLY/);
 assert.match(sql,/GRANT EXECUTE ON FUNCTION public\.basubasa_metadata_rights_write_capability_v1\(text,text\)\s+TO __RUNTIME__/);
 assert.doesNotMatch(sql,/GRANT\s+(?:SELECT|INSERT|UPDATE|DELETE|ALL)\b[^;]*\bTO\s+__RUNTIME__/i);
 assert.match(sql,/REVOKE ALL ON FUNCTION public\.basubasa_metadata_rights_write_capability_v1\(text,text\) FROM PUBLIC/);
});
test('SQL uses separate private key and validates authenticated session under locks',()=>{
 assert.match(sql,/CREATE SCHEMA basubasa_rights_private AUTHORIZATION __RIGHTS_OWNER__/);
 assert.match(sql,/octet_length\(secret\)=32/);
 assert.match(sql,/basubasa_crypto\.hmac/);
 assert.match(sql,/v_account\.auth_version<>v_auth_version/);
 assert.match(sql,/s\.revoked_at IS NULL AND s\.expires_at>clock_timestamp\(\) FOR SHARE/);
 assert.match(sql,/SECURITY DEFINER/);
 assert.match(sql,/SET search_path=pg_catalog,pg_temp/);
});
test('SQL serializes quota across paths and inspects media without adding holds',()=>{
 assert.match(sql,/pg_advisory_xact_lock\(hashtextextended\(v_actor::text,97414\)\)/);
 assert.match(sql,/basubasa_copyright_cases c/);
 assert.match(sql,/basubasa_rights_metadata_notices_v1 m/);
 assert.match(sql,/FROM public\.media_assets m/);
 assert.match(sql,/ORDER BY m\.id FOR SHARE/);
 assert.match(sql,/v_advanced/);
 assert.doesNotMatch(sql,/INSERT INTO\s+public\.basubasa_media_retention_holds/);
});
test('SQL refuses forged media preservation and returns only receipt',()=>{
 assert.match(sql,/'mediaPreserved',false,'storagePresence','not_verified'/);
 assert.match(sql,/INSERT INTO public\.basubasa_rights_metadata_notices_v1/);
 assert.doesNotMatch(sql,/RETURN(?:ING)?\s+[^;]*(?:claimant_email_snapshot|claimant_legal_name)/i);
});
test('bridge intentionally not mounted in application backend',()=>{
 const server=fs.readFileSync(path.join(sourceRoot,'backend/server.js'),'utf8');
 assert.doesNotMatch(server,/rightsMetadataWriteCapabilitySigner_REVIEW_ONLY/);
 assert.doesNotMatch(server,/basubasa_metadata_rights_write_capability_v1/);
});
