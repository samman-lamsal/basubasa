'use strict';
// REVIEW ONLY V2. Do not wire into active requests. Key must be supplied by a
// separately reviewed signing service, never read from request fields.
const crypto = require('node:crypto');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA = /^[a-f0-9]{64}$/;
const MAX_BYTES = 25 * 1024 * 1024;
const VERSION = 'basubasa-story-video-attachment-v1';
function refuse(){ const e = new Error('Story attachment proof unavailable');e.code='R2_STORY_ATTACHMENT_PROOF_DENIED';throw e; }
function uuid(v){ if(typeof v!=='string'||!UUID.test(v)) refuse();return v.toLowerCase(); }
function int(n,min,max){ if(!Number.isSafeInteger(n)||n<min||n>max) refuse();return n; }
function canonicalPayload(a){
  if(!a || typeof a!=='object') refuse();
  const accountId=uuid(a.accountId), mediaId=uuid(a.mediaId), attemptId=uuid(a.attemptId);
  const bytes=int(a.bytes,100,MAX_BYTES-1),durationMs=int(a.durationMs,1,30000);
  const width=int(a.width,720,720),height=int(a.height,1280,1280);
  if(!SHA.test(a.sha256||'')) refuse();
  return [VERSION,accountId,mediaId,attemptId,String(bytes),a.sha256,
    String(width),String(height),String(durationMs)].join('|');
}
function payloadHash(a){return crypto.createHash('sha256').update(canonicalPayload(a),'utf8').digest('hex');}
function createStoryProof({principal,attachment,requestId,expiresAtSec,secret,nowSec=Math.floor(Date.now()/1000)}){
  if(!principal || principal.accountType!=='normal' || typeof secret!=='string' || !/^[a-f0-9]{64}$/.test(secret))refuse();
  // Hex decoding matches the PostgreSQL proof_key.secret BYTEA and trusted
  // attachmentAuthorizationProof.js signer. Never HMAC the ASCII hex text.
  const actor=uuid(principal.id), session=uuid(principal.sessionId), request=uuid(requestId);
  if(request!==uuid(attachment?.attemptId))refuse();
  if(actor!==uuid(attachment?.accountId))refuse();
  const ver=int(principal.authVersion,0,2147483647);
  const now=int(nowSec,1,999999999999), expiration=int(expiresAtSec,now+1,now+30);
  const body=JSON.stringify(['basubasa-attachment-v1','story',actor,session,ver,
    request,payloadHash(attachment),expiration]);
  const signature=crypto.createHmac('sha256',Buffer.from(secret,'hex')).update(body,'utf8').digest('hex');
  return Object.freeze({body,signature});
}
module.exports={canonicalPayload,payloadHash,createStoryProof};
