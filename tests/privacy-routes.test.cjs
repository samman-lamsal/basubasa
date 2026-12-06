'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
// backend/db.js refuses to start without explicit DB_* configuration (fail-closed hardening). These
// cases validate input before any database work, so the router receives a pool that fails the test
// if it is ever used; no real configuration or connection is involved.
const Module = require('node:module');
const path = require('node:path');
const dbFile = path.join(__dirname, '../backend/db.js');
let dbUsed = 0;
const forbiddenPool = {query: async () => {dbUsed++; throw Error('DB_NOT_EXPECTED_BEFORE_VALIDATION');},
  connect: async () => {dbUsed++; throw Error('DB_NOT_EXPECTED_BEFORE_VALIDATION');}};
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (parent && Module._resolveFilename(request, parent) === dbFile) return forbiddenPool;
  return originalLoad.apply(this, arguments);
};
let privacyRouter;
try { privacyRouter = require('../backend/routes/privacy'); } finally { Module._load = originalLoad; }
test.after(() => assert.equal(dbUsed, 0, 'validation failures never reach the database'));

function findHandler(router, method, path) {
  for (const layer of router.stack) {
    if (layer.route && layer.route.path === path && layer.route.methods[method.toLowerCase()]) {
      const handlers = layer.route.stack.map(s => s.handle);
      return handlers[handlers.length - 1];
    }
  }
  return null;
}

test('privacy: POST /data-requests validates requestType', async () => {
  const handler = findHandler(privacyRouter, 'post', '/data-requests');
  assert.equal(typeof handler, 'function');

  const req = {
    user: { id: '11111111-1111-4111-8111-111111111111' },
    body: { requestType: 'invalid_type' }
  };
  let statusCode = 200;
  let responseData = null;
  const res = {
    status: (code) => { statusCode = code; return res; },
    json: (data) => { responseData = data; return res; }
  };

  await handler(req, res);
  assert.equal(statusCode, 400);
  assert.equal(responseData.success, false);
  assert.ok(responseData.error.includes('Invalid request type'));
});

test('privacy: POST /consents validates purpose and action', async () => {
  const handler = findHandler(privacyRouter, 'post', '/consents');
  assert.equal(typeof handler, 'function');

  // Invalid purpose
  const req1 = {
    user: { id: '11111111-1111-4111-8111-111111111111' },
    body: { purpose: 'unknown_purpose', action: 'granted', version: '1.0' },
    headers: {}
  };
  let statusCode = 200;
  let responseData = null;
  const res1 = {
    status: (code) => { statusCode = code; return res1; },
    json: (data) => { responseData = data; return res1; }
  };
  await handler(req1, res1);
  assert.equal(statusCode, 400);
  assert.ok(responseData.error.includes('Invalid consent purpose'));

  // Invalid action
  const req2 = {
    user: { id: '11111111-1111-4111-8111-111111111111' },
    body: { purpose: 'marketing_email', action: 'invalid_action', version: '1.0' },
    headers: {}
  };
  const res2 = {
    status: (code) => { statusCode = code; return res2; },
    json: (data) => { responseData = data; return res2; }
  };
  await handler(req2, res2);
  assert.equal(statusCode, 400);
  assert.ok(responseData.error.includes('Action must be granted or withdrawn'));

  // Terms of service withdrawal rejected
  const req3 = {
    user: { id: '11111111-1111-4111-8111-111111111111' },
    body: { purpose: 'terms_of_service', action: 'withdrawn', version: '1.0' },
    headers: {}
  };
  const res3 = {
    status: (code) => { statusCode = code; return res3; },
    json: (data) => { responseData = data; return res3; }
  };
  await handler(req3, res3);
  assert.equal(statusCode, 409);
  assert.ok(responseData.error.includes('Terms of service consent cannot be withdrawn'));
});

test('privacy: POST /illegal-content-reports validates parameters', async () => {
  const handler = findHandler(privacyRouter, 'post', '/illegal-content-reports');
  assert.equal(typeof handler, 'function');

  // Invalid content type
  const req = {
    user: null,
    body: {
      contentType: 'invalid_type',
      contentId: '11111111-1111-4111-8111-111111111111',
      illegalCategory: 'hate_speech',
      explanation: 'This violates the law and is harmful.'
    },
    headers: {}
  };
  let statusCode = 200;
  let responseData = null;
  const res = {
    status: (code) => { statusCode = code; return res; },
    json: (data) => { responseData = data; return res; }
  };

  await handler(req, res);
  assert.equal(statusCode, 400);
  assert.equal(responseData.success, false);
});
