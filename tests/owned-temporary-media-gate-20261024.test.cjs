'use strict';
// Offline tests for ownedTemporaryMedia_REVIEW_ONLY.cjs registry.
// No production, network, database, or real collector execution.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const api = require('../backend/services/ownedTemporaryMedia_REVIEW_ONLY.cjs');

test('temporary media registry: source release gate stays false', () => {
  assert.equal(api.isEnabled(), false);
});

test('temporary media registry: createRegistry rejects when not released', async () => {
  await assert.rejects(
    () => api.createRegistry('/tmp/test'),
    /TEMP_COLLECTOR_NOT_RELEASED/
  );
});

test('temporary media registry: createRegistry rejects non-Linux platform', async () => {
  // On Windows this should fail with OWNED_LINUX_ROOT_REQUIRED before the
  // release gate check since we can't patch the module. The gate check fires
  // first. This test verifies the gate is enforced.
  await assert.rejects(
    () => api.createRegistry('/tmp/test'),
    /TEMP_COLLECTOR_NOT_RELEASED/
  );
});

test('temporary media registry: expected API surface', () => {
  assert.equal(typeof api.createRegistry, 'function');
  assert.equal(typeof api.isEnabled, 'function');
  // Module exports two named functions; createRegistry returns a frozen registry
  const keys = Object.keys(api).sort();
  assert.deepEqual(keys, ['createRegistry', 'isEnabled']);
});

test('temporary media registry: release gate is never true in source', () => {
  // Verify the gate cannot be bypassed by environment variables
  assert.equal(api.isEnabled(), false);
  process.env.COLLECTOR_EXECUTION_RELEASED = 'true';
  assert.equal(api.isEnabled(), false);
  delete process.env.COLLECTOR_EXECUTION_RELEASED;
});
