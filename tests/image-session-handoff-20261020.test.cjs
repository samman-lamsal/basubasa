'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const root=path.resolve(__dirname,'..');
const read=n=>fs.readFileSync(path.join(root,n),'utf8');
test('both HTTP paths supply only authenticated middleware session',()=>{
 const s=read('backend/routes/media.js');
 const blocks=s.match(/principal:\s*\{\s*id:\s*req\.user\.id,[\s\S]*?\}/g)||[];
 assert.equal(blocks.length,2);
 for(const block of blocks){
  assert.match(block,/sessionId:\s*req\.user\.sessionId/);
  assert.doesNotMatch(block,/req\.body|req\.query|req\.params|req\.headers/);
 }
});
test('cutover assembly binds trusted session and fails closed',()=>{
 const s=read('review_proposals/r2ImageUploadCutoverAssembly_REVIEW_ONLY.cjs');
 assert.match(s,/UUID\.test\(principal\.sessionId\)/);
 assert.match(s,/authenticatedSessionId:principal\.sessionId/);
});
test('old coordinator is not accidentally promoted to trusted signed SQL writer',()=>{
 const s=read('review_proposals/r2AttestedImageAttachment_REVIEW_ONLY.cjs');
 assert.match(s,/UUID\.test\(authenticatedSessionId\)/);
 assert.doesNotMatch(s,/basubasa_attach_image_session_review_v1/);
 const gate=read('backend/services/r2AttestedImageRouteReview.js');
 assert.match(gate,/const RELEASE_APPROVED_IN_SOURCE = false/);
 const signer=read('review_proposals/sessionBoundImageWriter_REVIEW_ONLY.cjs');
 assert.match(signer,/basubasa_attach_image_session_review_v1/);
});
