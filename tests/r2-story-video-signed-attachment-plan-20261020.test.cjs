'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const {canonicalPayload,payloadHash,createStoryProof}=require('../backend/services/r2StoryVideoAttachmentProof_REVIEW_ONLY.cjs');
const SQL=fs.readFileSync(path.join(__dirname,'../review_proposals/story_video_signed_atomic_attachment_V1_REVIEW_ONLY.sql'),'utf8');
const ids={id:'00000000-0000-4000-8000-000000000001',sessionId:'00000000-0000-4000-8000-000000000002',mediaId:'00000000-0000-4000-8000-000000000003',attemptId:'00000000-0000-4000-8000-000000000004',requestId:'00000000-0000-4000-8000-000000000005'};
const attachment={accountId:ids.id,mediaId:ids.mediaId,attemptId:ids.attemptId,bytes:2500,sha256:'a'.repeat(64),width:720,height:1280,durationMs:12345};
const actor={id:ids.id,sessionId:ids.sessionId,authVersion:4,accountType:'normal'};
const secret='an-isolated-synthetic-test-key-of-at-least-32-bytes';
test('canonical bytes and signature bind exact Story claim',()=>{
 const canonical=canonicalPayload(attachment);
 assert.equal(canonical,['basubasa-story-video-attachment-v1',ids.id,ids.mediaId,ids.attemptId,'2500','a'.repeat(64),'720','1280','12345'].join('|'));
 const p=createStoryProof({principal:actor,attachment,requestId:ids.requestId,nowSec:1000,expiresAtSec:1020,secret});
 const arr=JSON.parse(p.body);assert.equal(arr.length,8);assert.equal(arr[1],'story');assert.equal(arr[2],ids.id);
 assert.equal(arr[3],ids.sessionId);assert.equal(arr[4],4);assert.equal(arr[6],payloadHash(attachment));
 assert.equal(p.signature,crypto.createHmac('sha256',secret).update(p.body).digest('hex'));
});
test('changing any DB identity/bytes/metadata changes the digest',()=>{
 for(const [field,changed] of Object.entries({mediaId:ids.requestId,attemptId:ids.requestId,bytes:2501,
  sha256:'b'.repeat(64),durationMs:12346})){
  assert.notEqual(payloadHash({...attachment,[field]:changed}),payloadHash(attachment),field);
 }
});
test('invalid identity, metadata, proof lifespan and credentials fail closed',()=>{
 const bad=[{bytes:0},{bytes:25*1024*1024},{width:719},{height:1279},{durationMs:30001},{sha256:'x'.repeat(64)},{accountId:'bad'}];
 for(const modification of bad)assert.throws(()=>canonicalPayload({...attachment,...modification}),/unavailable/);
 const base={principal:actor,attachment,requestId:ids.requestId,nowSec:1000,expiresAtSec:1020,secret};
 for(const modification of [{principal:{...actor,accountType:'anonymous'}},{principal:{...actor,id:ids.mediaId}},
 {principal:{...actor,sessionId:'not-uuid'}},{secret:'short'},{expiresAtSec:1031},{expiresAtSec:1000},{requestId:'nope'}])
  assert.throws(()=>createStoryProof({...base,...modification}),/unavailable/);
});
test('SQL contains actual atomic Story writes and locks (text only, not PG acceptance)',()=>{
 for(const token of ['SECURITY DEFINER','authorize_v1','FOR UPDATE','basubasa_r2_upload_attempts_review_v1',
 'story_video_upload_intents','story_video_uploads','INSERT INTO public.media_assets',
 "SET status='committed'", "SET state='attached'",'delivery_approved',
 'REVOKE ALL ON FUNCTION']) assert.ok(SQL.includes(token),token);
 assert.doesNotMatch(SQL,/GRANT\s+EXECUTE\s+ON\s+FUNCTION/i);
 assert.doesNotMatch(SQL,/DELETE\s+FROM\s+public\.basubasa_r2_upload_attempts_review_v1/i);
});
