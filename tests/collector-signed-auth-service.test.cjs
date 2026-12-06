'use strict';
// Offline tests for the production HMAC-based collector signed authorization
// service (backend/services/collectorSignedAuth.js). Uses ephemeral signing
// keys only. No database, network, or real collector execution.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');

// The module reads BASUBASA_COLLECTOR_SIGNING_KEY from env.
const TEST_KEY = crypto.randomBytes(32).toString('hex');

test('collectorSignedAuth: module loads and exports expected API', () => {
  process.env.BASUBASA_COLLECTOR_SIGNING_KEY = TEST_KEY;
  // Clear require cache so the module picks up the env var
  delete require.cache[require.resolve('../backend/services/collectorSignedAuth')];
  const mod = require('../backend/services/collectorSignedAuth');
  assert.equal(typeof mod.isEnabled, 'function');
  assert.equal(typeof mod.createApprovalToken, 'function');
  assert.equal(typeof mod.verifyApprovalToken, 'function');
  assert.equal(typeof mod.validateOutputPath, 'function');
  assert.equal(typeof mod.consumeNonceDb, 'function');
  assert.ok(Object.isFrozen(mod));
});

test('collectorSignedAuth: isEnabled returns true when key is set', () => {
  process.env.BASUBASA_COLLECTOR_SIGNING_KEY = TEST_KEY;
  delete require.cache[require.resolve('../backend/services/collectorSignedAuth')];
  const mod = require('../backend/services/collectorSignedAuth');
  assert.equal(mod.isEnabled(), true);
});

test('collectorSignedAuth: isEnabled returns false when key is missing', () => {
  const saved = process.env.BASUBASA_COLLECTOR_SIGNING_KEY;
  delete process.env.BASUBASA_COLLECTOR_SIGNING_KEY;
  delete require.cache[require.resolve('../backend/services/collectorSignedAuth')];
  const mod = require('../backend/services/collectorSignedAuth');
  assert.equal(mod.isEnabled(), false);
  process.env.BASUBASA_COLLECTOR_SIGNING_KEY = saved;
});

test('collectorSignedAuth: create and verify round-trip', () => {
  process.env.BASUBASA_COLLECTOR_SIGNING_KEY = TEST_KEY;
  delete require.cache[require.resolve('../backend/services/collectorSignedAuth')];
  const mod = require('../backend/services/collectorSignedAuth');

  const result = mod.createApprovalToken('publish', 'target-123', 'actor-456');
  assert.ok(result);
  assert.equal(typeof result.token, 'string');
  assert.ok(result.token.includes('.'));
  assert.equal(typeof result.nonce, 'string');
  assert.ok(result.expiresAt > Date.now());

  const verified = mod.verifyApprovalToken(result.token, 'publish', 'target-123');
  assert.ok(verified);
  assert.equal(verified.action, 'publish');
  assert.equal(verified.targetId, 'target-123');
  assert.equal(verified.actorId, 'actor-456');
});

test('collectorSignedAuth: replay prevention blocks reused token', () => {
  process.env.BASUBASA_COLLECTOR_SIGNING_KEY = TEST_KEY;
  delete require.cache[require.resolve('../backend/services/collectorSignedAuth')];
  const mod = require('../backend/services/collectorSignedAuth');

  const result = mod.createApprovalToken('publish', 'reel-1', 'actor-1');
  // First verification succeeds
  const first = mod.verifyApprovalToken(result.token, 'publish', 'reel-1');
  assert.ok(first);
  // Second verification MUST fail (nonce already consumed)
  const second = mod.verifyApprovalToken(result.token, 'publish', 'reel-1');
  assert.equal(second, null);
});

test('collectorSignedAuth: wrong action or target is rejected', () => {
  process.env.BASUBASA_COLLECTOR_SIGNING_KEY = TEST_KEY;
  delete require.cache[require.resolve('../backend/services/collectorSignedAuth')];
  const mod = require('../backend/services/collectorSignedAuth');

  const result = mod.createApprovalToken('publish', 'target-A', 'actor-B');
  assert.equal(mod.verifyApprovalToken(result.token, 'delete', 'target-A'), null);

  const result2 = mod.createApprovalToken('publish', 'target-A', 'actor-B');
  assert.equal(mod.verifyApprovalToken(result2.token, 'publish', 'target-WRONG'), null);
});

test('collectorSignedAuth: tampered token is rejected', () => {
  process.env.BASUBASA_COLLECTOR_SIGNING_KEY = TEST_KEY;
  delete require.cache[require.resolve('../backend/services/collectorSignedAuth')];
  const mod = require('../backend/services/collectorSignedAuth');

  const result = mod.createApprovalToken('publish', 'target-X', 'actor-Y');
  // Tamper with the payload part
  const parts = result.token.split('.');
  const tampered = 'AAAA' + parts[0].slice(4) + '.' + parts[1];
  assert.equal(mod.verifyApprovalToken(tampered, 'publish', 'target-X'), null);
});

test('collectorSignedAuth: wrong signing key rejects token', () => {
  process.env.BASUBASA_COLLECTOR_SIGNING_KEY = TEST_KEY;
  delete require.cache[require.resolve('../backend/services/collectorSignedAuth')];
  const mod = require('../backend/services/collectorSignedAuth');

  const result = mod.createApprovalToken('publish', 'tgt', 'act');

  // Now switch key
  process.env.BASUBASA_COLLECTOR_SIGNING_KEY = crypto.randomBytes(32).toString('hex');
  delete require.cache[require.resolve('../backend/services/collectorSignedAuth')];
  const mod2 = require('../backend/services/collectorSignedAuth');
  assert.equal(mod2.verifyApprovalToken(result.token, 'publish', 'tgt'), null);
});

test('collectorSignedAuth: createApprovalToken rejects missing params', () => {
  process.env.BASUBASA_COLLECTOR_SIGNING_KEY = TEST_KEY;
  delete require.cache[require.resolve('../backend/services/collectorSignedAuth')];
  const mod = require('../backend/services/collectorSignedAuth');

  assert.throws(() => mod.createApprovalToken('', 'tgt', 'act'));
  assert.throws(() => mod.createApprovalToken('action', '', 'act'));
  assert.throws(() => mod.createApprovalToken('action', 'tgt', ''));
});

test('collectorSignedAuth: validateOutputPath prevents traversal', () => {
  process.env.BASUBASA_COLLECTOR_SIGNING_KEY = TEST_KEY;
  delete require.cache[require.resolve('../backend/services/collectorSignedAuth')];
  const mod = require('../backend/services/collectorSignedAuth');

  const base = path.resolve('c:/safe/output');
  assert.equal(mod.validateOutputPath(path.join(base, 'file.json'), base), true);
  assert.equal(mod.validateOutputPath(path.join(base, 'sub', 'file.json'), base), true);
  // Traversal
  assert.equal(mod.validateOutputPath(path.join(base, '..', 'escape.json'), base), false);
  // Hidden files
  assert.equal(mod.validateOutputPath(path.join(base, '.hidden', 'file.json'), base), false);
  // Outside base
  assert.equal(mod.validateOutputPath('c:/other/file.json', base), false);
});

test('collectorSignedAuth: consumeNonceDb rejects invalid pool', async () => {
  process.env.BASUBASA_COLLECTOR_SIGNING_KEY = TEST_KEY;
  delete require.cache[require.resolve('../backend/services/collectorSignedAuth')];
  const mod = require('../backend/services/collectorSignedAuth');

  const result = await mod.consumeNonceDb(null, 'nonce', Date.now() + 60000);
  assert.equal(result, false);
});
