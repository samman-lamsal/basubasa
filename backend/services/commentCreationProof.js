'use strict';
const crypto = require('node:crypto');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$(?![\s\S])/i;
function message(user, requestId, postId, parentId, content, expiresAt) {
    if (!user || !UUID.test(user.id || '') || !UUID.test(user.sessionId || '') ||
        !Number.isSafeInteger(user.authVersion) || user.authVersion < 0 ||
        !UUID.test(requestId || '') || !UUID.test(postId || '') ||
        (parentId !== null && !UUID.test(parentId || '')) ||
        typeof content !== 'string' || !content || content !== content.trim() ||
        content.length > 3000 || !Number.isSafeInteger(expiresAt)) throw Error('Invalid creation proof');
    return ['basubasa-comment-create-v1',user.id.toLowerCase(),user.sessionId.toLowerCase(),
        user.authVersion,requestId.toLowerCase(),postId.toLowerCase(),parentId?.toLowerCase() || '-',
        crypto.createHash('sha256').update(content,'utf8').digest('hex'),expiresAt].join('\n');
}
function signedCreation(user, requestId, postId, parentId, content) {
    const key = process.env.BASUBASA_COMMENT_MUTATION_SIGNING_KEY_HEX;
    if (typeof key !== 'string' || key.length!==64 || !/^[a-f0-9]{64}$/i.test(key)) throw Error('Creation signing key unavailable');
    const expiresAt = Math.floor(Date.now()/1000)+30;
    return {expiresAt, signature:crypto.createHmac('sha256',Buffer.from(key,'hex'))
        .update(message(user,requestId,postId,parentId,content,expiresAt),'utf8').digest('hex')};
}
module.exports={message,signedCreation,UUID};
