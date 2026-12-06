'use strict';
// Private DSR export envelope, deliberately separate from the R2 media pipeline.
// Requires an externally provisioned 256-bit export key and a trusted writer.
const crypto = require('node:crypto');
const MAX_EXPORT_BYTES = 4 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function validId(value) { return typeof value === 'string' && UUID.test(value); }
function keyFromEnv(value = process.env.BASUBASA_DSR_EXPORT_KEY_HEX) {
  if (typeof value !== 'string' || !/^[0-9a-fA-F]{64}$/.test(value))
    throw new Error('DSR export encryption key unavailable');
  return Buffer.from(value, 'hex');
}
function aad(requestId, accountId) {
  if (!validId(requestId) || !validId(accountId)) throw new Error('Invalid DSR artifact identity');
  return Buffer.from(`basubasa:dsr:v1:${requestId.toLowerCase()}:${accountId.toLowerCase()}`, 'utf8');
}
function sealExport({requestId, accountId, plaintext, key}) {
  if (!Buffer.isBuffer(plaintext) || !plaintext.length || plaintext.length > MAX_EXPORT_BYTES)
    throw new Error('Invalid DSR export size');
  const secret = keyFromEnv(key);
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm',secret,nonce);
  cipher.setAAD(aad(requestId,accountId));
  const encryptedPayload = Buffer.concat([cipher.update(plaintext),cipher.final()]);
  return {encryptedPayload, nonce, authTag:cipher.getAuthTag(),
    plaintextBytes:plaintext.length,
    plaintextSha256:crypto.createHash('sha256').update(plaintext).digest('hex')};
}
function openExport({requestId, accountId, artifact, key}) {
  if (!artifact || !Buffer.isBuffer(artifact.encrypted_payload) ||
      !Buffer.isBuffer(artifact.nonce) || !Buffer.isBuffer(artifact.auth_tag) ||
      artifact.nonce.length!==12 || artifact.auth_tag.length!==16 ||
      artifact.encrypted_payload.length<1 || artifact.encrypted_payload.length>MAX_EXPORT_BYTES ||
      !Number.isSafeInteger(Number(artifact.plaintext_bytes)) ||
      Number(artifact.plaintext_bytes)<1 || Number(artifact.plaintext_bytes)>MAX_EXPORT_BYTES ||
      !/^[0-9a-f]{64}$/i.test(artifact.plaintext_sha256)) throw new Error('Invalid DSR envelope');
  const decipher = crypto.createDecipheriv('aes-256-gcm',keyFromEnv(key),artifact.nonce);
  decipher.setAAD(aad(requestId,accountId));
  decipher.setAuthTag(artifact.auth_tag);
  const plain = Buffer.concat([decipher.update(artifact.encrypted_payload),decipher.final()]);
  const digest = crypto.createHash('sha256').update(plain).digest('hex');
  if (plain.length!==Number(artifact.plaintext_bytes) ||
      !crypto.timingSafeEqual(Buffer.from(digest,'hex'),Buffer.from(artifact.plaintext_sha256,'hex')))
    throw new Error('DSR export integrity verification failed');
  return plain;
}
module.exports={MAX_EXPORT_BYTES,sealExport,openExport,validId};
