'use strict';
// Review overlay only. In a release build, call solely after verified requireAuth
// and never expose this signing key through route responses or SQL grants.
const crypto = require('node:crypto');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function message(actor, version, sessionId, operation, commentId, content, expiresAt) {
  if (!UUID.test(actor) || !UUID.test(sessionId) || !UUID.test(commentId) ||
      !Number.isSafeInteger(version) || version < 0 ||
      !['edit', 'delete'].includes(operation) || typeof content !== 'string' ||
      !Number.isSafeInteger(expiresAt)) throw Error('Invalid mutation proof inputs');
  const contentHash = crypto.createHash('sha256').update(content, 'utf8').digest('hex');
  return `basubasa-comment-mutation-v2\n${operation}\n${actor.toLowerCase()}\n${sessionId.toLowerCase()}\n${version}\n${commentId.toLowerCase()}\n${contentHash}\n${expiresAt}`;
}
function signedMutation(user, operation, commentId, content) {
  if (!user || user.id == null || !UUID.test(user.sessionId || '') || !Number.isSafeInteger(user.authVersion))
    throw Error('Authenticated actor proof unavailable');
  const key = process.env.BASUBASA_COMMENT_MUTATION_SIGNING_KEY_HEX;
  if (typeof key !== 'string' || !/^[a-f0-9]{64}$/i.test(key))
    throw Error('Comment mutation signing key unavailable');
  const expiresAt = Math.floor(Date.now() / 1000) + 30;
  const body = message(user.id, user.authVersion, user.sessionId, operation, commentId, content, expiresAt);
  const signature = crypto.createHmac('sha256', Buffer.from(key, 'hex'))
    .update(body, 'utf8').digest('hex');
  return { expiresAt, signature };
}
module.exports = { signedMutation, message };
