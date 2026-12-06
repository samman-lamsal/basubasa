"use strict";
// REVIEW ONLY. Denial-only, opt-in transport fence for the in-process buffer
// uploader. A JavaScript capability is NOT a security boundary against a
// malicious module running in this process. The journal role/SQL, bucket IAM,
// signed identity, and source-closed HTTP routes remain mandatory.
const crypto = require('node:crypto');
const REFUSE_ENV = 'BASUBASA_REFUSE_UNJOURNALED_R2_BUFFER_WRITES';
const pending = new WeakMap();
const SHA = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
function strictBufferRefusalActive() { return process.env[REFUSE_ENV] === '1'; }
function denied() {
  const error = new Error('Unjournaled R2 buffer write disabled: accepted one-use journal capability required');
  error.code = 'R2_BUFFER_JOURNAL_CAPABILITY_REQUIRED';
  throw error;
}
function issueAfterPossiblyWritten(attempt, dbRow) {
  // The trusted journal adapter must RETURN the database row from its
  // committed transition. An undefined/mismatching row is not evidence.
  if (!attempt || !UUID.test(attempt.attemptId || '') ||
      !UUID.test(attempt.mediaId || '') || !UUID.test(attempt.ownerAccountId || '') ||
      !['images', 'reels'].includes(attempt.kind) ||
      typeof attempt.key !== 'string' || !attempt.key ||
      typeof attempt.contentType !== 'string' || !attempt.contentType ||
      !Number.isSafeInteger(attempt.expectedBytes) || attempt.expectedBytes < 1 ||
      !SHA.test(attempt.expectedSha256 || '') ||
      !dbRow || dbRow.attempt_id !== attempt.attemptId ||
      dbRow.state !== 'possibly_written') denied();
  const token = Object.freeze(Object.create(null));
  pending.set(token, {
    attemptId: attempt.attemptId,
    kind: attempt.kind,
    key: attempt.key,
    contentType: attempt.contentType,
    bytes: attempt.expectedBytes,
    sha256: attempt.expectedSha256
  });
  return token;
}
function consumeForBufferWrite({capability,kind,key,buffer,contentType}) {
  if (!strictBufferRefusalActive()) return;
  if (!capability || (typeof capability !== 'object' && typeof capability !== 'function')) denied();
  const claim = pending.get(capability);
  // Consume before checking fields so a rejected token can never be replayed.
  pending.delete(capability);
  if (!claim || !Buffer.isBuffer(buffer) || claim.kind !== kind ||
      claim.key !== key || claim.contentType !== contentType ||
      claim.bytes !== buffer.length ||
      crypto.createHash('sha256').update(buffer).digest('hex') !== claim.sha256) denied();
}
module.exports = { strictBufferRefusalActive, issueAfterPossiblyWritten, consumeForBufferWrite };
