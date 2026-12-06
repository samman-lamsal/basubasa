'use strict';
// M-2 / M-4 (media phase): Arachnid Shield adapter + image scan runner configuration. Offline, no network, no DB.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const B = path.resolve(__dirname, '../backend');
const arachnid = require(path.join(B, 'services/arachnidShieldProvider'));
const csam = require(path.join(B, 'services/csamHashProvider'));
const cycle = require(path.join(B, 'scripts/mediaImageScanCycle'));

const bytes = Buffer.from('synthetic-webp-bytes');
const sha = crypto.createHash('sha256').update(bytes).digest('hex');
const env = { BASUBASA_ARACHNID_USERNAME: 'u', BASUBASA_ARACHNID_PASSWORD: 'p' };
const reply = (status, body) => async () => ({ ok: status < 400, status, json: async () => body });

test('arachnid: no-known-match on the same bytes -> no_match; request shape is correct', async () => {
  let seen;
  const fetchImpl = async (url, opts) => { seen = { url, opts }; return reply(200, { sha256_hex: sha, classification: 'no-known-match', match_type: null })(); };
  const r = await arachnid.create({ env, fetchImpl }).check({ bytes, mediaType: 'image', contentSha256: sha });
  assert.deepEqual(r, { outcome: 'no_match' });
  assert.equal(seen.url, 'https://shield.projectarachnid.com/v1/media/');
  assert.equal(seen.opts.method, 'POST');
  assert.equal(seen.opts.headers['Content-Type'], 'image/webp');
  assert.equal(seen.opts.headers.Authorization, 'Basic ' + Buffer.from('u:p').toString('base64'));
  assert.equal(seen.opts.redirect, 'error');
  assert.equal(seen.opts.body, bytes);
});

test('arachnid: csam and harmful-to-children are both a match; only the outcome is returned', async () => {
  for (const classification of ['csam', 'harmful-to-children']) {
    const r = await arachnid.create({ env, fetchImpl: reply(200, { sha256_hex: sha, classification, match_type: 'near', near_match_details: [{ x: 1 }] }) })
      .check({ bytes, mediaType: 'image', contentSha256: sha });
    assert.deepEqual(r, { outcome: 'match' });
  }
});

test('arachnid: fails closed on digest mismatch, HTTP errors, unknown classification, bad JSON, network errors', async () => {
  const cases = [
    [reply(200, { sha256_hex: 'f'.repeat(64), classification: 'no-known-match', match_type: null }), 'ARACHNID_DIGEST_MISMATCH'],
    [reply(401, { detail: 'unauthorized' }), 'ARACHNID_HTTP_401'],
    [reply(200, { sha256_hex: sha, classification: 'something-new', match_type: null }), 'ARACHNID_UNKNOWN_CLASSIFICATION'],
    [reply(200, { sha256_hex: sha, classification: 'no-known-match', match_type: 'near' }), 'ARACHNID_UNKNOWN_CLASSIFICATION'],
    [async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('x'); } }), 'ARACHNID_REQUEST_FAILED'],
    [async () => { throw new Error('ECONNRESET'); }, 'ARACHNID_REQUEST_FAILED'],
  ];
  for (const [fetchImpl, code] of cases) {
    await assert.rejects(arachnid.create({ env, fetchImpl }).check({ bytes, mediaType: 'image', contentSha256: sha }), { code });
  }
});

test('arachnid: credentials required; lab URL refused outside development and off loopback', async () => {
  const ok = reply(200, { sha256_hex: sha, classification: 'no-known-match', match_type: null });
  await assert.rejects(arachnid.create({ env: {}, fetchImpl: ok }).check({ bytes, mediaType: 'image', contentSha256: sha }), { code: 'ARACHNID_CREDENTIALS_UNAVAILABLE' });
  for (const e of [{ NODE_ENV: 'production', BASUBASA_ARACHNID_LAB_URL: 'http://127.0.0.1:3199/v1/' },
                   { NODE_ENV: 'development', BASUBASA_ARACHNID_LAB_URL: 'https://evil.example/v1/' }]) {
    await assert.rejects(arachnid.create({ env: { ...env, ...e }, fetchImpl: ok }).check({ bytes, mediaType: 'image', contentSha256: sha }), { code: 'ARACHNID_LAB_URL_REFUSED' });
  }
  await assert.rejects(arachnid.create({ env, fetchImpl: ok }).check({ bytes, mediaType: 'video', contentSha256: sha }), { code: 'ARACHNID_UNSUPPORTED_MEDIA' });
});

test('csamHashProvider: arachnid is registered; unknown/missing provider stays unavailable (fail closed)', async () => {
  await assert.rejects(csam.check({ bytes, mediaType: 'image', contentSha256: sha }, { env: {} }), { code: 'CSAM_PROVIDER_UNAVAILABLE' });
  const r = await csam.check({ bytes, mediaType: 'image', contentSha256: sha }, { env: { BASUBASA_CSAM_HASH_PROVIDER: 'arachnid' } });
  assert.equal(r.provider, 'arachnid');
  assert.notEqual(r.outcome, 'no_match'); // without credentials it can never clear an image
});

test('scan runner: refuses without the execute switch, with foreign secrets, or with unknown arguments', () => {
  assert.throws(() => cycle.config({}, []), { code: 'CONFIG_EXECUTE_NOT_ENABLED' });
  assert.throws(() => cycle.config({ BASUBASA_IMAGE_SCAN_EXECUTE: '1', JWT_ACCESS_SECRET: 'x' }, []));
  assert.throws(() => cycle.config({ BASUBASA_IMAGE_SCAN_EXECUTE: '1', BASUBASA_MEDIA_REVIEW_KEY_HEX: 'x' }, []));
  assert.throws(() => cycle.config({ BASUBASA_IMAGE_SCAN_EXECUTE: '1' }, ['--video']), { code: 'CONFIG_UNKNOWN_ARGUMENT' });
  const c = cycle.config({ BASUBASA_IMAGE_SCAN_EXECUTE: '1' }, []);
  assert.equal(c.expectedLogin, 'basubasa_media_scan_login');
  assert.equal(c.batch, 10);
  assert.equal(c.retryAfterMinutes, 10);
});

test('scan runner: refuses to run as the web login (socialapp)', async () => {
  const pool = { query: async () => ({ rowCount: 1, rows: [{ session_user: 'socialapp', current_user: 'socialapp', rolsuper: false,
    rolbypassrls: false, rolcreaterole: false, rolcreatedb: false, rolreplication: false }] }) };
  await assert.rejects(cycle.main([], { BASUBASA_IMAGE_SCAN_EXECUTE: '1' }, [], { pool, worker: { runOne: async () => {} } }),
    { code: 'LOGIN_IS_FORBIDDEN_ROLE' });
});

const flag = require(path.join(B, 'services/mediaFlagOverride'));
test('mild-flag override: only violence/harassment, never sexual/child/graphic; reason required', () => {
  assert.deepEqual([...flag.OVERRIDABLE], ['violence', 'harassment']);
  assert.equal(flag.isOverridable(['violence']), true);
  assert.equal(flag.isOverridable(['violence', 'harassment']), true);
  for (const bad of [[], ['sexual'], ['sexual/minors'], ['violence/graphic'], ['self-harm'], ['violence', 'sexual'], ['hate'], 'violence', null])
    assert.equal(flag.isOverridable(bad), false, JSON.stringify(bad));
  assert.equal(flag.validReason('short'), false);
  assert.equal(flag.validReason('          '), false);
  assert.equal(flag.validReason('Cartoon game art only'), true);
  assert.match(flag.sqlOverridableScan('j'), /<@ '\["violence","harassment"\]'::jsonb/);
  assert.match(flag.sqlReasonedLatestApproval('m', 'j'), /lr\.created_at >= j\.completed_at/);
});

const clean = require(path.join(B, 'scripts/photoCleanupWorker'));
test('photo cleanup: dry run by default; execute needs the switch; 30-day floor; foreign secrets refused', () => {
  assert.equal(clean.config({}, []).execute, false);
  assert.throws(() => clean.config({}, ['--execute']), { code: 'CONFIG_EXECUTE_NOT_ENABLED' });
  assert.equal(clean.config({ BASUBASA_PHOTO_CLEANUP_EXECUTE: '1' }, ['--execute']).execute, true);
  assert.throws(() => clean.config({ BASUBASA_PHOTO_CLEANUP_DAYS: '7' }, []));
  assert.throws(() => clean.config({ RESEND_API_KEY: 're_x' }, []));
  assert.throws(() => clean.config({}, ['--all']), { code: 'CONFIG_UNKNOWN_ARGUMENT' });
  assert.equal(clean.config({}, []).root, '/var/www/basubasa-media');
});

test('photo cleanup: eraseFile refuses unsafe keys and non-files, tolerates already-missing files', async () => {
  const ok = 'posts/images/0198a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.webp';
  const calls = [];
  const fileStat = async () => ({ isFile: () => true });
  assert.equal(await clean.eraseFile('/var/www/basubasa-media', ok, async f => calls.push(f), fileStat), 'erased');
  assert.equal(calls[0], path.resolve('/var/www/basubasa-media', ok));
  for (const bad of ['../etc/passwd', 'posts/images/../../x.webp', 'avatars/0198a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.webp', 'posts/images/x.webp', '/etc/shadow'])
    await assert.rejects(clean.eraseFile('/var/www/basubasa-media', bad, async () => {}, fileStat), { code: 'UNSAFE_OBJECT_KEY' });
  await assert.rejects(clean.eraseFile('/r', ok, async () => {}, async () => ({ isFile: () => false })), { code: 'NOT_A_REGULAR_FILE' });
  const gone = async () => { throw Object.assign(new Error('x'), { code: 'ENOENT' }); };
  assert.equal(await clean.eraseFile('/r', ok, async () => {}, gone), 'already_gone');
  await assert.rejects(clean.eraseFile('/r', ok, async () => { throw Object.assign(new Error('x'), { code: 'EACCES' }); }, fileStat), { code: 'EACCES' });
});
