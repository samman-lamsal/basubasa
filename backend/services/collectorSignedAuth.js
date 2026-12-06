'use strict';
// Collector signed authorization: HMAC-based trust anchor for the collector/
// scanner approval pipeline. Prevents replay attacks and ensures that
// collector output publication requires a genuine signed approval token.
//
// The trust anchor key is provisioned externally and stored in an environment
// variable. This module NEVER generates its own approval authority.

const crypto = require('crypto');
const {logError:logFailureSafely} = require('./safeErrorLog');

const ALGORITHM = 'sha256';
const TOKEN_EXPIRY_MS = 5 * 60 * 1000; // 5 minutes
const NONCE_BYTES = 16;
const MAX_PAYLOAD_BYTES = 4096;

// Nonce replay window: in-memory set with time-based expiry.
// A production deployment should use Redis or a shared store.
const usedNonces = new Map();
const NONCE_WINDOW_MS = 10 * 60 * 1000; // 10 minutes

// Periodic nonce cleanup (every 5 minutes)
let cleanupTimer = null;
function startNonceCleanup() {
  if (cleanupTimer) return;
  cleanupTimer = setInterval(() => {
    const cutoff = Date.now() - NONCE_WINDOW_MS;
    for (const [nonce, ts] of usedNonces) {
      if (ts < cutoff) usedNonces.delete(nonce);
    }
  }, 5 * 60 * 1000).unref();
}

function getSigningKey() {
  const key = process.env.BASUBASA_COLLECTOR_SIGNING_KEY;
  if (!key || typeof key !== 'string' || key.length < 32) {
    return null;
  }
  return key;
}

function isEnabled() {
  return getSigningKey() !== null;
}

// Create a signed approval token for a specific action.
// Returns { token, nonce, issuedAt, expiresAt } or null if signing is not configured.
function createApprovalToken(action, targetId, actorId) {
  const key = getSigningKey();
  if (!key) return null;

  if (typeof action !== 'string' || !action ||
      typeof targetId !== 'string' || !targetId ||
      typeof actorId !== 'string' || !actorId) {
    throw new TypeError('Action, targetId, and actorId are required');
  }

  const nonce = crypto.randomBytes(NONCE_BYTES).toString('hex');
  const issuedAt = Date.now();
  const expiresAt = issuedAt + TOKEN_EXPIRY_MS;

  const payload = JSON.stringify({
    action,
    targetId,
    actorId,
    nonce,
    iat: issuedAt,
    exp: expiresAt
  });

  if (Buffer.byteLength(payload) > MAX_PAYLOAD_BYTES) {
    throw new Error('Approval payload exceeds maximum size');
  }

  const hmac = crypto.createHmac(ALGORITHM, key);
  hmac.update(payload);
  const signature = hmac.digest('hex');

  startNonceCleanup();

  return {
    token: Buffer.from(payload).toString('base64url') + '.' + signature,
    nonce,
    issuedAt,
    expiresAt
  };
}

// Verify a signed approval token. Returns the parsed payload or null.
function verifyApprovalToken(token, expectedAction, expectedTargetId) {
  const key = getSigningKey();
  if (!key || typeof token !== 'string' ||
      token.length > Math.ceil(MAX_PAYLOAD_BYTES / 3) * 4 + 65) return null;

  const parts = token.split('.');
  if (parts.length !== 2) return null;
  // Reject malformed encodings before decoding or timingSafeEqual, which
  // throws on unequal buffer lengths. Exact lengths also reject trailing LF.
  if (parts[1].length !== 64 || !/^[a-f0-9]+$/.test(parts[1]) ||
      !parts[0] || !/^[A-Za-z0-9_-]+$/.test(parts[0])) return null;

  let payloadStr;
  try {
    const bytes = Buffer.from(parts[0], 'base64url');
    payloadStr = bytes.toString('utf8');
    if (bytes.toString('base64url') !== parts[0] ||
        !Buffer.from(payloadStr, 'utf8').equals(bytes)) return null;
  } catch {
    return null;
  }

  if (Buffer.byteLength(payloadStr) > MAX_PAYLOAD_BYTES) return null;

  // Verify HMAC
  const hmac = crypto.createHmac(ALGORITHM, key);
  hmac.update(payloadStr);
  const expectedSig = hmac.digest('hex');

  if (!crypto.timingSafeEqual(
    Buffer.from(parts[1], 'hex'),
    Buffer.from(expectedSig, 'hex')
  )) {
    return null;
  }

  let payload;
  try {
    payload = JSON.parse(payloadStr);
  } catch {
    return null;
  }

  // Validate structure
  if (!payload || typeof payload !== 'object' ||
      typeof payload.action !== 'string' ||
      typeof payload.targetId !== 'string' ||
      typeof payload.actorId !== 'string' ||
      typeof payload.nonce !== 'string' ||
      !Number.isSafeInteger(payload.iat) ||
      !Number.isSafeInteger(payload.exp) ||
      payload.exp <= payload.iat || payload.exp - payload.iat > TOKEN_EXPIRY_MS) {
    return null;
  }

  // Check expiry
  const now = Date.now();
  if (now >= payload.exp || now < payload.iat - 30000) {
    return null;
  }

  // Check expected values
  if (expectedAction && payload.action !== expectedAction) return null;
  if (expectedTargetId && payload.targetId !== expectedTargetId) return null;

  // Replay prevention: check and consume nonce
  if (usedNonces.has(payload.nonce)) {
    logFailureSafely('api.service', 'Collector approval replay detected');
    return null;
  }
  usedNonces.set(payload.nonce, now);
  startNonceCleanup();

  return {
    action: payload.action,
    targetId: payload.targetId,
    actorId: payload.actorId,
    nonce: payload.nonce,
    issuedAt: payload.iat,
    expiresAt: payload.exp
  };
}

// Verify that a collector output path is within allowed boundaries.
// Prevents directory traversal and writing outside designated output directories.
function validateOutputPath(outputPath, allowedBase) {
  if (typeof outputPath !== 'string' || typeof allowedBase !== 'string') return false;
  const path = require('path');
  const resolved = path.resolve(outputPath);
  const base = path.resolve(allowedBase);

  // Must be within the allowed base directory
  if (!resolved.startsWith(base + path.sep) && resolved !== base) return false;

  // No path traversal
  const relative = path.relative(base, resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative)) return false;

  // No hidden files or directories
  if (relative.split(path.sep).some(p => p.startsWith('.'))) return false;

  return true;
}

// Database-backed nonce verification for production (replaces in-memory set).
// Stores consumed nonces in a table to prevent replay across multiple workers.
async function consumeNonceDb(pool, nonce, expiresAt) {
  if (!pool || typeof pool.query !== 'function') return false;
  try {
    const result = await pool.query(
      `INSERT INTO public.basubasa_collector_nonces (nonce, expires_at)
       VALUES ($1, to_timestamp($2/1000.0))
       ON CONFLICT (nonce) DO NOTHING
       RETURNING nonce`,
      [nonce, expiresAt]);
    return result.rowCount === 1;
  } catch (e) {
    logFailureSafely('api.service', 'Nonce DB consumption error:', e.code || 'error');
    return false;
  }
}

module.exports = Object.freeze({
  isEnabled,
  createApprovalToken,
  verifyApprovalToken,
  validateOutputPath,
  consumeNonceDb,
  // Exposed for testing only
  _usedNonces: usedNonces,
  _NONCE_WINDOW_MS: NONCE_WINDOW_MS,
  _TOKEN_EXPIRY_MS: TOKEN_EXPIRY_MS
});
