'use strict';
// B6 (REVIEW ONLY): external age-assurance provider abstraction. No vendor is registered; adapters here are fakes.
const test = require('node:test'), assert = require('node:assert/strict'), path = require('node:path');
const aa = require(path.join(__dirname, '..', 'backend/services/ageAssuranceProvider'));
const NOW = new Date('2026-11-07T12:00:00Z');
const ok = { outcome: 'verified_18_plus', verifiedAt: '2026-11-07T11:59:00Z', method: 'facial_age_estimation', level: 'standard', reference: 'ref_123' };

test('disabled unless enabled AND a registered provider is configured (no vendor ships in source)', async () => {
  assert.equal(aa.configuredProvider({}), null);
  assert.equal(aa.configuredProvider({ BASUBASA_AGE_ASSURANCE_PROVIDER: 'x', BASUBASA_AGE_ASSURANCE_ENABLED: '1' }), null);
  await assert.rejects(aa.startSession('n1', { env: {} }), e => e.code === 'AGE_ASSURANCE_UNAVAILABLE');
  assert.equal((await aa.readResult('n1', { env: {} })).outcome, 'error');
});

test('minimal verified result is kept; nothing else', () => {
  const r = aa.normalizeResult('acme', ok, NOW);
  assert.deepEqual(r, { provider: 'acme', outcome: 'verified_18_plus', verifiedAt: '2026-11-07T11:59:00.000Z', method: 'facial_age_estimation', level: 'standard', reference: 'ref_123', reason: null });
});

test('identity documents, faces, names, DOB or estimated age are refused (over-collection)', () => {
  for (const extra of [{ documentImage: 'x' }, { selfie: 'x' }, { face_template: [1] }, { fullName: 'A' }, { dateOfBirth: '1990-01-01' },
    { estimated_age: 31 }, { address: 'x' }, { nationality: 'NP' }, { meta: { passport_number: 'x' } }])
    assert.equal(aa.normalizeResult('acme', { ...ok, ...extra }, NOW).reason, 'over_collection_refused', JSON.stringify(extra));
  assert.equal(aa.normalizeResult('acme', { ...ok, score: 0.9 }, NOW).reason, 'unexpected_attribute');
});

test('fail closed: malformed, unknown outcome, bad method/level, future timestamp, bad reference', () => {
  assert.equal(aa.normalizeResult('acme', null, NOW).outcome, 'error');
  assert.equal(aa.normalizeResult('acme', { ...ok, outcome: 'probably_adult' }, NOW).outcome, 'error');
  assert.equal(aa.normalizeResult('acme', { ...ok, method: 'vibes' }, NOW).outcome, 'error');
  assert.equal(aa.normalizeResult('acme', { ...ok, level: 'max' }, NOW).outcome, 'error');
  assert.equal(aa.normalizeResult('acme', { ...ok, verifiedAt: '2026-11-08T00:00:00Z' }, NOW).outcome, 'error');
  assert.equal(aa.normalizeResult('acme', { ...ok, reference: 'has spaces' }, NOW).outcome, 'error');
  assert.equal(aa.normalizeResult('acme', { outcome: 'not_verified' }, NOW).outcome, 'not_verified');
});

test('assurance levels: high satisfies standard, not the reverse; non-verified never satisfies', () => {
  const std = aa.normalizeResult('acme', ok, NOW), high = aa.normalizeResult('acme', { ...ok, level: 'high', method: 'id_document' }, NOW);
  assert.equal(aa.satisfies(std, 'standard'), true); assert.equal(aa.satisfies(std, 'high'), false);
  assert.equal(aa.satisfies(high, 'high'), true); assert.equal(aa.satisfies(null, 'standard'), false);
  assert.equal(aa.satisfies({ outcome: 'not_verified' }, 'standard'), false);
});

test('market table is empty until counsel decides: every country falls back to the D33 baseline', () => {
  assert.deepEqual(Object.keys(aa.MARKET_REQUIREMENTS), []);
  for (const c of ['AU', 'GB', 'NP', 'IN', 'US', 'zz', undefined]) assert.equal(aa.requiredAssurance(c), 'self_declared');
  assert.equal(aa.requiredAssurance('au', { AU: 'high' }), 'high');
});

test('registered fake adapter: errors and over-collection are contained; only a nonce is passed', async () => {
  const reg = new Map(); let seen = null;
  const env = { BASUBASA_AGE_ASSURANCE_PROVIDER: 'fakeco', BASUBASA_AGE_ASSURANCE_ENABLED: '1' };
  reg.set('fakeco', { startSession: async a => { seen = a; return { url: 'https://example.invalid/s' }; }, readResult: async () => { throw new Error('down'); } });
  assert.deepEqual(await aa.startSession('nonce_1', { env, registry: reg }), { provider: 'fakeco', url: 'https://example.invalid/s' });
  assert.deepEqual(seen, { nonce: 'nonce_1' });
  assert.equal((await aa.readResult('nonce_1', { env, registry: reg })).reason, 'adapter_error');
  assert.throws(() => aa.register('lab-x', { startSession() {}, readResult() {} }), /Invalid/);
});
