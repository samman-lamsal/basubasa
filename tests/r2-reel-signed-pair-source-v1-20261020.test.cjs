'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs');
const crypto=require('node:crypto');
const proof=require('../backend/services/r2ReelPairAttachmentProof_V1_REVIEW_ONLY.cjs');
const u=()=>crypto.randomUUID();
function fixture(){
 const principal={id:u(),sessionId:u(),authVersion:12,accountType:'normal'};
 const attachment={accountId:principal.id,reelId:u(),videoMediaId:u(),thumbnailMediaId:u(),videoAttemptId:u(),thumbnailAttemptId:u(),videoBytes:123000,videoSha:'a'.repeat(64),thumbnailBytes:6300,thumbnailSha:'b'.repeat(64),width:720,height:1280,thumbnailWidth:360,thumbnailHeight:640,durationMs:4500,identity:'normal',trackId:null,clipStartMs:0,clipDurationMs:0,caption:'Private test video'};
 return {principal,attachment,secret:'fa'.repeat(32),nowSec:1770000000};
}
test('real HMAC signature verifies using decoded hex secret',()=>{
 const a=fixture(), q=proof.createReelProof(a);
 const want=crypto.createHmac('sha256',Buffer.from(a.secret,'hex')).update(q.body).digest('hex');
 assert.equal(q.signature,want);
 const claims=JSON.parse(q.body);
 assert.equal(claims[1],'reel');assert.equal(claims[2],a.principal.id);
 assert.equal(claims[5],a.attachment.videoAttemptId);
 assert.equal(claims[6],proof.payloadHash(a.attachment));
 assert.equal(claims[7],a.nowSec+30);
});
test('video and thumbnail IDs and hashes change the signed payload',()=>{
 const f=fixture();const baseline=proof.payloadHash(f.attachment);
 for(const [key,value] of [['videoMediaId',u()],['thumbnailMediaId',u()],['videoSha','1'.repeat(64)],['thumbnailSha','2'.repeat(64)],['caption','Altered caption'],['identity','anonymous'],['durationMs',4501]]){
  assert.notEqual(proof.payloadHash({...f.attachment,[key]:value}),baseline,key);
 }
});
test('nullable music track canonicalization and scope',()=>{
 const f=fixture();const t=u();
 assert.notEqual(proof.payloadHash({...f.attachment,trackId:t,clipDurationMs:2000}),proof.payloadHash(f.attachment));
 assert.throws(()=>proof.payloadHash({...f.attachment,trackId:t,clipDurationMs:0}),{code:'REEL_ATTACHMENT_PROOF_DENIED'});
 assert.throws(()=>proof.payloadHash({...f.attachment,trackId:null,clipDurationMs:2000}),{code:'REEL_ATTACHMENT_PROOF_DENIED'});
 assert.throws(()=>proof.payloadHash({...f.attachment,trackId:t,clipDurationMs:5000}),{code:'REEL_ATTACHMENT_PROOF_DENIED'});
});
test('anonymous mode proof requires matching independently verified principal',()=>{
 const f=fixture();
 assert.throws(()=>proof.createReelProof({...f,attachment:{...f.attachment,identity:'anonymous'}}),{code:'REEL_ATTACHMENT_PROOF_DENIED'});
 const ok=proof.createReelProof({...f,principal:{...f.principal,accountType:'anonymous'},attachment:{...f.attachment,identity:'anonymous'}});
 assert.equal(JSON.parse(ok.body)[1],'reel');
});
test('mismatched account and malformed signer secrets denied',()=>{
 const f=fixture();
 assert.throws(()=>proof.createReelProof({...f,attachment:{...f.attachment,accountId:u()}}),{code:'REEL_ATTACHMENT_PROOF_DENIED'});
 assert.throws(()=>proof.createReelProof({...f,secret:'invalid'}),{code:'REEL_ATTACHMENT_PROOF_DENIED'});
 assert.throws(()=>proof.createReelProof({...f,principal:{...f.principal,authVersion:-1}}),{code:'REEL_ATTACHMENT_PROOF_DENIED'});
});
test('oversize, duplicate IDs and dimensions denied',()=>{
 const f=fixture();
 for(const x of [{videoBytes:50000000},{thumbnailBytes:20000001},{videoMediaId:f.attachment.thumbnailMediaId},{thumbnailAttemptId:f.attachment.videoAttemptId},{width:100},{thumbnailHeight:1280},{durationMs:60001},{caption:'a'.repeat(2201)}]){
  assert.throws(()=>proof.payloadHash({...f.attachment,...x}),{code:'REEL_ATTACHMENT_PROOF_DENIED'});
 }
});
test('canonical hash is deterministic without an account database',()=>{
 const f=fixture();
 assert.equal(proof.payloadHash(f.attachment),proof.payloadHash({...f.attachment}));
 assert.equal(proof.VERSION,'basubasa-reel-pair-attachment-v1');
});
test('SQL function stays source-only, uses transaction authorizer and private pending media',()=>{
 const sql=fs.readFileSync(path.join(__dirname,'../review_proposals/reel_pair_signed_atomic_attachment_V1_REVIEW_ONLY.sql'),'utf8');
 assert.match(sql,/REVIEW ONLY/);
 assert.match(sql,/SECURITY DEFINER/);
 assert.match(sql,/authorize_v1\(p_body,p_mac,'reel',v_hash\)/);
 assert.match(sql,/public\.basubasa_r2_claim_lock_review_v1\(v_key_thumb\)/);
 assert.match(sql,/public\.basubasa_r2_claim_lock_review_v1\(v_key_video\)/);
 assert.match(sql,/v_j\.state IS DISTINCT FROM 'verified'/);
 assert.match(sql,/status='queued'/);
 assert.match(sql,/public_delivery_status\)/);
 assert.match(sql,/'ready','pending'/);
 assert.match(sql,/v_trackrow\.worldwide_allowed IS DISTINCT FROM true/);
 assert.match(sql,/context_id=v_reel/);
 assert.doesNotMatch(sql,/GRANT EXECUTE .*attach_reel_pair_v1/i);
});
