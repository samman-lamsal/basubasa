'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const src=require('../backend/services/r2StoryVideoAttachmentProof_V2_REVIEW_ONLY.cjs');
const sql=fs.readFileSync(path.join(__dirname,'../review_proposals/story_video_signed_atomic_attachment_V2_REVIEW_ONLY.sql'),'utf8');
const ids={accountId:'fb280e47-97fb-4eef-9bdc-bc06178432c1',mediaId:'8f553040-76ce-447a-8853-e5190a328fd2',attemptId:'ba4ff432-7cb0-4cf7-92b6-41499437f658'};
const p={id:ids.accountId,sessionId:'ed27b902-b773-496f-a8f7-dba7428d8d11',authVersion:0,accountType:'normal'};
const attachment={...ids,bytes:38922,sha256:'a'.repeat(64),width:720,height:1280,durationMs:7000};
const secret='b4'.repeat(32);
test('canonical hash binds all fixed Story upload identity and duration fields',()=>{
 const payload=src.canonicalPayload(attachment);
 assert.equal(src.payloadHash(attachment),crypto.createHash('sha256').update(payload).digest('hex'));
 for(const field of ['accountId','mediaId','attemptId','bytes','sha256','width','height','durationMs']){
  const altered={...attachment};altered[field]= field==='bytes'? attachment.bytes+1:field==='durationMs'?attachment.durationMs+1:field==='sha256'?'c'.repeat(64):field==='width'?721:field==='height'?1281:field==='accountId'?'bba8bedb-0425-418e-9b02-a89099f835d1':'d5f99a9e-28ae-412f-82da-eb7669a95581';
  if(field==='width'||field==='height')assert.throws(()=>src.payloadHash(altered));
  else assert.notEqual(src.payloadHash(altered),src.payloadHash(attachment));
 }
});
test('proof uses decoded 32-byte hex key, matching database hmac bytea secret',()=>{
 const proof=src.createStoryProof({principal:p,attachment,requestId:ids.attemptId,expiresAtSec:110,nowSec:100,secret});
 assert.deepEqual(JSON.parse(proof.body),['basubasa-attachment-v1','story',ids.accountId,p.sessionId,0,ids.attemptId,src.payloadHash(attachment),110]);
 assert.equal(proof.signature,crypto.createHmac('sha256',Buffer.from(secret,'hex')).update(proof.body).digest('hex'));
 assert.notEqual(proof.signature,crypto.createHmac('sha256',secret).update(proof.body).digest('hex'));
});
test('wrong nonce, key, principal, range and account type are all rejected',()=>{
 const base={principal:p,attachment,requestId:ids.attemptId,expiresAtSec:110,nowSec:100,secret};
 const rejects=[
  {...base,requestId:'aa8a6f5d-5eba-41ac-a684-c7a8c6e1649b'},
  {...base,secret:'x'.repeat(64)},
  {...base,principal:{...p,accountType:'anonymous'}},
  {...base,principal:{...p,id:'aa8a6f5d-5eba-41ac-a684-c7a8c6e1649b'}},
  {...base,attachment:{...attachment,durationMs:30001}},
  {...base,expiresAtSec:131}
 ];
 for(const v of rejects)assert.throws(()=>src.createStoryProof(v),{code:'R2_STORY_ATTACHMENT_PROOF_DENIED'});
});
test('SQL binds canonical proof before R2 key lock and journal lock',()=>{
 const matches=[sql.indexOf('authorize_v1('),sql.indexOf('basubasa_r2_claim_lock_review_v1(v_key)'),sql.indexOf('FROM public.basubasa_r2_upload_attempts_review_v1')];
 assert.ok(matches.every(n=>n>=0));assert.ok(matches[0]<matches[1]&&matches[1]<matches[2]);
 assert.match(sql,/p_attempt::text OR\s+basubasa_attachment_private\.authorize_v1/);
 assert.match(sql,/s\.revoked_at IS NULL AND s\.expires_at>/);
 assert.match(sql,/public\.media_safety_jobs/);
 assert.match(sql,/public\.basubasa_media_object_key_reservations_v1/);
 assert.match(sql,/REVOKE ALL ON FUNCTION basubasa_attachment_private\.attach_story_video_v2/);
 assert.doesNotMatch(sql,/^\s*GRANT\s+EXECUTE/mi);
});
