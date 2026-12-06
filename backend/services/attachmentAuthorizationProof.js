'use strict';
// Internal signing contract for future DB attachment entrypoints. Not mounted.
// Claims MUST come from verified JWT/session middleware, never request fields.
const crypto=require('node:crypto');
const uuid=value=>typeof value==='string' && value.length===36 && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const hash=value=>typeof value==='string' && value.length===64 && /^[0-9a-f]{64}$/.test(value);
function signAttachment({operation,actorId,sessionId,authVersion,requestId,payloadSha256},key,now=Date.now()) {
 if(!['post_image','avatar','reel','story'].includes(operation) ||
    !uuid(actorId)||!uuid(sessionId)||!uuid(requestId)||
    !Number.isInteger(authVersion)||authVersion<0||authVersion>2147483647||
    !hash(payloadSha256)||!hash(key)||!Number.isSafeInteger(now)||now<0)
    throw new TypeError('Invalid attachment proof context');
 const body=JSON.stringify(['basubasa-attachment-v1',operation,actorId.toLowerCase(),
    sessionId.toLowerCase(),authVersion,requestId.toLowerCase(),payloadSha256,Math.floor(now/1000)+30]);
 return Object.freeze({body,signature:crypto.createHmac('sha256',Buffer.from(key,'hex')).update(body,'utf8').digest('hex')});
}
module.exports={signAttachment};
