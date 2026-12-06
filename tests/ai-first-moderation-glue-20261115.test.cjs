'use strict';
// AI-first moderation glue (REVIEW ONLY): csamHashProvider + mediaAutoModeration. Pure units with a fake DB.
// The authoritative decision logic is in SQL and covered by tools/local-staging/automod_acceptance.sh (PG18).
const test = require('node:test'), assert = require('node:assert/strict'), path = require('node:path');
const csam = require(path.join(__dirname, '..', 'backend/services/csamHashProvider'));
const { afterScan } = require(path.join(__dirname, '..', 'backend/services/mediaAutoModeration'));
const SHA = 'a'.repeat(64), ID = '018f0000-0000-7000-8000-000000000001';
const fakeDb = (decision = { outcome: 'decided', decision: 'auto_publish' }, failOn = null) => {
  const calls = [];
  return { calls, async query(sql, params) { calls.push({ sql, params }); if (failOn && sql.includes(failOn)) throw Object.assign(new Error('x'), { code: '42501' }); return { rows: [{ r: decision }] }; } };
};

test('no provider configured -> CSAM_PROVIDER_UNAVAILABLE (fail closed)', async () => {
  await assert.rejects(csam.check({ contentSha256: SHA }, { env: {} }), e => e.code === 'CSAM_PROVIDER_UNAVAILABLE');
});
test('provider timeout or malformed answer -> recorded as error, never no_match', async () => {
  const reg = new Map([['slowprov', { check: () => new Promise(() => {}) }], ['badprov', { check: async () => ({ outcome: 'maybe' }) }]]);
  assert.deepEqual(await csam.check({ contentSha256: SHA }, { env: { BASUBASA_CSAM_HASH_PROVIDER: 'slowprov' }, registry: reg, timeoutMs: 30 }), { provider: 'slowprov', outcome: 'error' });
  assert.deepEqual(await csam.check({ contentSha256: SHA }, { env: { BASUBASA_CSAM_HASH_PROVIDER: 'badprov' }, registry: reg }), { provider: 'badprov', outcome: 'error' });
});
test('lab providers cannot be registered in source', () => {
  assert.throws(() => csam.register('lab-synthetic', { check() {} }), /Invalid CSAM/);
});
test('afterScan records the hash result then asks SQL to decide', async () => {
  const db = fakeDb();
  const r = await afterScan({ db, mediaId: ID, contentSha256: SHA, mediaType: 'image' }, { hashCheck: async () => ({ provider: 'photodna', outcome: 'no_match' }) });
  assert.equal(r.decision, 'auto_publish');
  assert.match(db.calls[0].sql, /basubasa_media_hash_check_record_v1/); assert.deepEqual(db.calls[0].params, [ID, SHA, 'photodna', 'no_match']);
  assert.match(db.calls[1].sql, /basubasa_media_auto_decide_v1/);
});
test('provider unavailable -> no hash record, decision still requested (SQL will require human review)', async () => {
  const db = fakeDb({ outcome: 'decided', decision: 'human_review' });
  const r = await afterScan({ db, mediaId: ID, contentSha256: SHA }, { hashCheck: csam.check });
  assert.equal(r.decision, 'human_review'); assert.equal(db.calls.length, 1); assert.match(db.calls[0].sql, /auto_decide/);
});
test('decision failure never throws and reports failed_closed', async () => {
  const r = await afterScan({ db: fakeDb(undefined, 'auto_decide'), mediaId: ID, contentSha256: SHA }, { hashCheck: async () => ({ provider: 'p1', outcome: 'no_match' }) });
  assert.deepEqual(r, { outcome: 'failed_closed', reason: 'decision_error' });
});
test('unknown decision value from DB is treated as failed_closed', async () => {
  const r = await afterScan({ db: fakeDb({ outcome: 'decided', decision: 'publish_anyway' }), mediaId: ID, contentSha256: SHA }, { hashCheck: async () => ({ provider: 'p1', outcome: 'no_match' }) });
  assert.equal(r.outcome, 'failed_closed');
});
test('invalid media id -> failed_closed without touching the DB', async () => {
  const db = fakeDb(); const r = await afterScan({ db, mediaId: 'nope', contentSha256: SHA });
  assert.equal(r.outcome, 'failed_closed'); assert.equal(db.calls.length, 0);
});
