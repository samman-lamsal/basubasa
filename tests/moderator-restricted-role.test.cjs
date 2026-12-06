'use strict';
// Offline tests for the moderationActorTransactionGuard.js — validates the
// SECURITY DEFINER fallback logic and authorization enforcement.
// No real database; uses mock client objects.
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  assertModerationActorInTransaction,
  sendModerationAuthFailure
} = require('../backend/services/moderationActorTransactionGuard');

const UUID = '12345678-1234-1234-8234-123456789abc';
const SESSION = '12345678-1234-1234-8234-123456789def';

function makeReq(overrides = {}) {
  return {
    user: { id: UUID, sessionId: SESSION, authVersion: 1, ...overrides.user },
    moderator: { accountId: UUID, role: 'moderator', ...overrides.moderator },
    ...(overrides.admin ? { admin: overrides.admin } : {})
  };
}

function makeAccount(overrides = {}) {
  return {
    id: UUID, role: 'moderator', status: 'active', auth_version: 1,
    deactivated_at: null, deletion_requested_at: null, ...overrides
  };
}

// Mock client that simulates the SECURITY DEFINER function being available
function makeClient(account, opts = {}) {
  const sessionRow = { id: SESSION };
  const calls = [];
  return {
    calls,
    query: async (sql, params) => {
      calls.push(sql);
      if (sql.includes('basubasa_lock_account_for_share')) {
        if (opts.fnMissing) {
          const err = new Error('function does not exist');
          err.code = '42883';
          throw err;
        }
        if (opts.fnError) {
          throw new Error('unexpected DB error');
        }
        return { rowCount: account ? 1 : 0, rows: account ? [account] : [] };
      }
      if (sql.includes('FROM public.accounts WHERE')) {
        throw new Error('Forbidden direct account-table fallback');
      }
      if (sql.includes('basubasa_lock_session_for_share')) {
        if (opts.sessionFnMissing) {
          const err = new Error('function does not exist');
          err.code = '42883';
          throw err;
        }
        if (opts.noSession) return { rowCount: 0, rows: [] };
        return { rowCount: 1, rows: [sessionRow] };
      }
      if (sql.includes('FROM public.sessions WHERE')) {
        throw new Error('Forbidden direct session-table fallback');
      }
      return { rowCount: 0, rows: [] };
    }
  };
}

test('moderationActorTransactionGuard: succeeds via SECURITY DEFINER function', async () => {
  const client = makeClient(makeAccount());
  const req = makeReq();
  // Should not throw
  await assertModerationActorInTransaction(client, req, false);
});

test('moderationActorTransactionGuard: missing account function fails closed without direct SQL', async () => {
  const client = makeClient(makeAccount(), { fnMissing: true });
  await assert.rejects(assertModerationActorInTransaction(client, makeReq(), false),
    err => err.code === '42883');
  assert.equal(client.calls.length, 1);
  assert(!client.calls.some(sql => sql.includes('FROM public.accounts WHERE')));
});

test('moderationActorTransactionGuard: propagates non-42883 errors', async () => {
  const client = makeClient(makeAccount(), { fnError: true });
  const req = makeReq();
  await assert.rejects(
    () => assertModerationActorInTransaction(client, req, false),
    /unexpected DB error/
  );
});

test('moderationActorTransactionGuard: rejects when account not found', async () => {
  const client = makeClient(null);
  const req = makeReq();
  await assert.rejects(
    () => assertModerationActorInTransaction(client, req, false),
    (err) => err.code === 'MODERATION_AUTH_REVOKED'
  );
});

test('moderationActorTransactionGuard: rejects when account is not active', async () => {
  const client = makeClient(makeAccount({ status: 'suspended' }));
  const req = makeReq();
  await assert.rejects(
    () => assertModerationActorInTransaction(client, req, false),
    (err) => err.code === 'MODERATION_ACTOR_FORBIDDEN'
  );
});

test('moderationActorTransactionGuard: rejects when auth_version mismatch', async () => {
  const client = makeClient(makeAccount({ auth_version: 2 }));
  const req = makeReq();
  await assert.rejects(
    () => assertModerationActorInTransaction(client, req, false),
    (err) => err.code === 'MODERATION_ACTOR_FORBIDDEN'
  );
});

test('moderationActorTransactionGuard: rejects when role is wrong', async () => {
  const client = makeClient(makeAccount({ role: 'user' }));
  const req = makeReq();
  await assert.rejects(
    () => assertModerationActorInTransaction(client, req, false),
    (err) => err.code === 'MODERATION_ACTOR_FORBIDDEN'
  );
});

test('moderationActorTransactionGuard: rejects when deactivated', async () => {
  const client = makeClient(makeAccount({ deactivated_at: new Date() }));
  const req = makeReq();
  await assert.rejects(
    () => assertModerationActorInTransaction(client, req, false),
    (err) => err.code === 'MODERATION_ACTOR_FORBIDDEN'
  );
});

test('moderationActorTransactionGuard: rejects when session is expired/revoked', async () => {
  const client = makeClient(makeAccount(), { noSession: true });
  const req = makeReq();
  await assert.rejects(
    () => assertModerationActorInTransaction(client, req, false),
    (err) => err.code === 'MODERATION_AUTH_REVOKED'
  );
});

test('moderationActorTransactionGuard: admin-only check rejects moderator', async () => {
  const client = makeClient(makeAccount({ role: 'admin' }));
  // req.admin is missing → should reject
  const req = makeReq();
  await assert.rejects(
    () => assertModerationActorInTransaction(client, req, true),
    (err) => err.code === 'MODERATION_AUTH_REVOKED'
  );
});

test('moderationActorTransactionGuard: admin-only succeeds for admin', async () => {
  const client = makeClient(makeAccount({ role: 'admin' }));
  const req = makeReq({
    admin: { accountId: UUID, role: 'admin' },
    moderator: { accountId: UUID, role: 'admin' }
  });
  await assertModerationActorInTransaction(client, req, true);
});

test('moderationActorTransactionGuard: rejects null client', async () => {
  const req = makeReq();
  await assert.rejects(
    () => assertModerationActorInTransaction(null, req, false),
    (err) => err.code === 'MODERATION_AUTH_REVOKED'
  );
});

test('moderationActorTransactionGuard: rejects missing user', async () => {
  const client = makeClient(makeAccount());
  await assert.rejects(
    () => assertModerationActorInTransaction(client, { user: null, moderator: { accountId: UUID, role: 'moderator' } }, false),
    (err) => err.code === 'MODERATION_AUTH_REVOKED'
  );
});

test('moderationActorTransactionGuard: missing session function fails closed without direct SQL', async () => {
  const client = makeClient(makeAccount(), { sessionFnMissing: true });
  await assert.rejects(assertModerationActorInTransaction(client, makeReq(), false),
    err => err.code === '42883');
  assert.equal(client.calls.length, 2);
  assert(!client.calls.some(sql => sql.includes('FROM public.sessions WHERE')));
});

test('moderationActorTransactionGuard: both functions missing rejects on first missing function', async () => {
  const client = makeClient(makeAccount(), { fnMissing: true, sessionFnMissing: true });
  await assert.rejects(assertModerationActorInTransaction(client, makeReq(), false),
    err => err.code === '42883');
  assert.equal(client.calls.length, 1);
});

test('moderationActorTransactionGuard: failed helper rolls back through transaction owner', async () => {
  const rightsReviewTransaction = require('../backend/services/rightsReviewTransaction');
  const client = makeClient(makeAccount(), { fnMissing: true });
  const issued = [];
  const released = [];
  const query = client.query;
  client.query = async (sql, params) => {
    issued.push(sql);
    if (sql === 'BEGIN' || sql === 'ROLLBACK' || sql.startsWith('SET LOCAL')) {
      return { rowCount: 0, rows: [] };
    }
    return query(sql, params);
  };
  client.release = error => released.push(error);
  await assert.rejects(rightsReviewTransaction(
    { connect: async () => client },
    async tx => { await assertModerationActorInTransaction(tx, makeReq(), false); return { abort: false }; },
    'abort'
  ), err => err.code === '42883');
  assert.equal(issued.filter(sql => sql === 'ROLLBACK').length, 1);
  assert(!issued.includes('COMMIT'));
  assert.equal(released.length, 1);
  assert.equal(released[0], null);
});

test('sendModerationAuthFailure: handles MODERATION_AUTH_REVOKED', () => {
  let statusCode = null, body = null;
  const res = {
    status: (code) => { statusCode = code; return { json: (b) => { body = b; } }; }
  };
  const error = new Error('test');
  error.code = 'MODERATION_AUTH_REVOKED';
  const handled = sendModerationAuthFailure(res, error, { discardError: null });
  assert.equal(handled, true);
  assert.equal(statusCode, 401);
  assert.equal(body.success, false);
});

test('sendModerationAuthFailure: handles MODERATION_ACTOR_FORBIDDEN', () => {
  let statusCode = null;
  const res = {
    status: (code) => { statusCode = code; return { json: () => {} }; }
  };
  const error = new Error('test');
  error.code = 'MODERATION_ACTOR_FORBIDDEN';
  const handled = sendModerationAuthFailure(res, error, { discardError: null });
  assert.equal(handled, true);
  assert.equal(statusCode, 403);
});

test('sendModerationAuthFailure: returns false for discardError', () => {
  const res = {};
  const error = new Error('test');
  error.code = 'MODERATION_AUTH_REVOKED';
  const handled = sendModerationAuthFailure(res, error, { discardError: new Error('rollback fail') });
  assert.equal(handled, false);
});

test('sendModerationAuthFailure: returns false for unknown error', () => {
  const res = {};
  const handled = sendModerationAuthFailure(res, new Error('random'), { discardError: null });
  assert.equal(handled, false);
});
