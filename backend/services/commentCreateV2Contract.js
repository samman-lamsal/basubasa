'use strict';
// Dormant V2 contract: selected only behind two source-level readiness gates.
// A matching audited SQL function does not yet exist outside the disposable lab.
const crypto = require('node:crypto');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const validId = (x) => typeof x === 'string' && UUID.test(x);
const sameId = (a,b) => validId(a) && validId(b) && a.toLowerCase() === b.toLowerCase();
const bad = () => { throw new Error('COMMENT_V2_CONTRACT_INVALID'); };
function resolveAuthorMode(accountType, requestedMode) {
  if (!['normal', 'anonymous'].includes(accountType)) bad();
  const mode = requestedMode === undefined ? accountType : requestedMode;
  if (!['normal', 'anonymous'].includes(mode)) bad();
  if (mode === 'normal' && accountType !== 'normal') bad();
  return mode;
}
function canonicalRequest(fields) {
  if (!fields || !validId(fields.actorId) || !validId(fields.sessionId) ||
      !validId(fields.requestId) || !validId(fields.postId) ||
      !(fields.parentCommentId === null || validId(fields.parentCommentId)) ||
      !Number.isSafeInteger(fields.authVersion) || fields.authVersion < 0 ||
      !Number.isSafeInteger(fields.expiresAt) || fields.expiresAt < 0 ||
      typeof fields.content !== 'string' || !fields.content ||
      fields.content !== fields.content.trim() || fields.content.length > 3000) bad();
  const mode = resolveAuthorMode(fields.accountType, fields.authorMode);
  return Object.freeze({
    actorId: fields.actorId.toLowerCase(), sessionId: fields.sessionId.toLowerCase(),
    authVersion: fields.authVersion, requestId: fields.requestId.toLowerCase(),
    postId: fields.postId.toLowerCase(),
    parentCommentId: fields.parentCommentId?.toLowerCase() ?? null,
    content: fields.content, expiresAt: fields.expiresAt,
    accountType: fields.accountType, authorMode: mode
  });
}
function messageV2(fields) {
  const f = canonicalRequest(fields);
  // Domain separated from existing v1 proof, with mode cryptographically bound.
  return ['basubasa-comment-create-v2', f.actorId, f.sessionId,
    f.authVersion, f.requestId, f.postId, f.parentCommentId || '-',
    crypto.createHash('sha256').update(f.content, 'utf8').digest('hex'),
    f.authorMode, f.expiresAt].join('\n');
}
function createdCommentResponseV2(value, expected) {
  const x = canonicalRequest(expected);
  if (!value || value.outcome !== 'created' || !validId(value.id) ||
      !sameId(value.postId, x.postId) ||
      (x.parentCommentId === null ? value.parentCommentId !== null :
        !sameId(value.parentCommentId, x.parentCommentId)) ||
      value.content !== x.content || typeof value.createdAt !== 'string' ||
      !Number.isFinite(Date.parse(value.createdAt))) bad();
  const i = value.identity;
  // These are UNTRUSTED unless returned by a reviewed SECURITY DEFINER SQL
  // function after verifying the request proof and all identity invariants.
  if (!i || !sameId(i.accountId, x.actorId) ||
      !sameId(i.contextId, x.postId) ||
      i.mode !== x.authorMode || i.accountType !== x.accountType) bad();
  let author;
  if (i.mode === 'anonymous') {
    if (!validId(i.aliasId) || !sameId(i.aliasAccountId, x.actorId) ||
        !sameId(i.aliasContextId, x.postId) ||
        typeof i.alias !== 'string' || !/^anon_[0-9a-f]{8}$/.test(i.alias)) bad();
    // Named profile fields must never leak into anonymous responses.
    author = {type: 'anonymous', alias: i.alias};
  } else if (i.mode === 'normal') {
    // A normal-profile user's separate anonymous Comment elsewhere in the
    // conversation is NOT a reason to reject this explicit named Comment.
    if (x.accountType !== 'normal' || i.aliasId !== null ||
        i.alias !== null || i.aliasAccountId !== null ||
        i.aliasContextId !== null ||
        !sameId(i.profileAccountId, x.actorId) ||
        typeof i.username !== 'string' || !i.username.trim() ||
        typeof i.displayName !== 'string') bad();
    author = {type: 'normal', username: i.username, displayName: i.displayName};
  } else bad();
  return {id:value.id,postId:x.postId,parentCommentId:x.parentCommentId,
    content:x.content,createdAt:value.createdAt,author};
}
module.exports = {resolveAuthorMode, canonicalRequest, messageV2,
  createdCommentResponseV2};
