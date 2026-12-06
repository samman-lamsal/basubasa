'use strict';
// Internal, inactive contract. Principal comes from verified auth middleware.
const crypto=require('node:crypto');
const {signAttachment}=require('./attachmentAuthorizationProof');
const uuid=v=>typeof v==='string'&&v.length===36&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const sha=v=>typeof v==='string'&&v.length===64&&/^[0-9a-f]{64}$/.test(v);
function prepareImageCommand({principal,attempt,purpose,width,height},key,now=Date.now()){
 if(!principal||!attempt||!['normal','anonymous'].includes(principal.accountType)||
    !['post_image','avatar'].includes(purpose)||(purpose==='avatar'&&principal.accountType!=='normal')||
    !uuid(principal.id)||!uuid(principal.sessionId)||!uuid(attempt.attemptId)||!uuid(attempt.mediaId)||
    attempt.ownerAccountId!==principal.id||attempt.kind!=='images'||attempt.contentType!=='image/webp'||
    !sha(attempt.expectedSha256)||!Number.isSafeInteger(attempt.expectedBytes)||attempt.expectedBytes<1||attempt.expectedBytes>20000000||
    !Number.isInteger(width)||!Number.isInteger(height)||width<1||height<1||
    width>(purpose==='avatar'?512:2560)||height>(purpose==='avatar'?512:2560)||
    attempt.key!==(purpose==='avatar'?`avatars/${attempt.mediaId}.webp`:`posts/images/${attempt.mediaId}.webp`))throw new TypeError('Invalid signed image command');
 const values=[purpose,attempt.attemptId,attempt.mediaId,principal.id,attempt.key,attempt.expectedSha256,attempt.expectedBytes,width,height];
 // Fixed ASCII grammar: every field is validated; no field may contain '|'.
 // PostgreSQL derives the same digest from its actual function arguments.
 const payload='basubasa-image-attachment-v1|'+values.join('|');
 const payloadSha256=crypto.createHash('sha256').update(payload,'utf8').digest('hex');
 const proof=signAttachment({operation:purpose,actorId:principal.id,sessionId:principal.sessionId,authVersion:principal.authVersion,
  requestId:attempt.attemptId,payloadSha256},key,now);
 return Object.freeze({payloadSha256,parameters:Object.freeze([proof.body,proof.signature,...values])});
}
module.exports={prepareImageCommand};
