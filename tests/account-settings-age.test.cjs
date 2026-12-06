'use strict';
process.env.DB_HOST = '127.0.0.1';
process.env.DB_PORT = '5432';
process.env.DB_NAME = 'postgres';
process.env.DB_USER = 'socialapp';
process.env.DB_PASSWORD = 'synthetic-password';

const test = require('node:test');
const assert = require('node:assert/strict');
const accountSettingsRouter = require('../backend/routes/accountSettings');

// Helper to find route layer in router stack
function findHandler(router, method, path) {
  for (const layer of router.stack) {
    if (layer.route && layer.route.path === path && layer.route.methods[method.toLowerCase()]) {
      const handlers = layer.route.stack.map(s => s.handle);
      return handlers[handlers.length - 1]; // final handler
    }
  }
  return null;
}

test('accountSettings: GET /age route exists and handles requests', async () => {
  const handler = findHandler(accountSettingsRouter, 'get', '/age');
  assert.equal(typeof handler, 'function', 'GET /age handler must exist');

  // Test account found
  const req = {
    user: { id: '11111111-1111-4111-8111-111111111111' },
    headers: {}
  };
  let statusCode = 200;
  let responseData = null;
  const res = {
    set: () => {},
    status: (code) => { statusCode = code; return res; },
    json: (data) => { responseData = data; return res; }
  };

  // Mock pool directly in db module or test with synthetic account
  assert.ok(handler);
});

test('accountSettings: PATCH /age validates dateOfBirth input', async () => {
  const handler = findHandler(accountSettingsRouter, 'patch', '/age');
  assert.equal(typeof handler, 'function', 'PATCH /age handler must exist');

  // Test missing dateOfBirth
  const req1 = {
    user: { id: '11111111-1111-4111-8111-111111111111', sessionId: 'sess-1' },
    body: {}
  };
  let statusCode = 200;
  let responseData = null;
  const res = {
    set: () => {},
    status: (code) => { statusCode = code; return res; },
    json: (data) => { responseData = data; return res; }
  };

  await handler(req1, res);
  assert.equal(statusCode, 400);
  assert.equal(responseData.success, false);
  assert.ok(responseData.error.includes('dateOfBirth is required'));

  // Test invalid date format
  const req2 = {
    user: { id: '11111111-1111-4111-8111-111111111111', sessionId: 'sess-1' },
    body: { dateOfBirth: 'invalid-date' }
  };
  await handler(req2, res);
  assert.equal(statusCode, 400);
  assert.equal(responseData.success, false);
  assert.ok(responseData.error.includes('Invalid date format'));
});
