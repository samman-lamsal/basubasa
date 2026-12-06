'use strict';
// G1-G3 worker entrypoints: offline fences (no database). PG18 process-level acceptance:
// tools/release-candidate/worker_lab/worker_entrypoints_lab.py.
const test = require('node:test'), assert = require('node:assert/strict');
const path = require('node:path'), cp = require('node:child_process');
const rt = require('../backend/services/workerRuntime');
const erasure = require('../backend/scripts/accountErasureWorker');
const dsr = require('../backend/scripts/dsrExportJobWorker');
const orphan = require('../backend/scripts/r2OrphanCleanupRun');
const {loadOrphanStorageConfig} = require('../backend/services/r2OrphanStorageAdapter');
const code = fn => { try { fn(); return 'NO_ERROR'; } catch (e) { return e.code; } };
const ST = {BASUBASA_ORPHAN_R2_ENDPOINT: 'https://abc123.r2.cloudflarestorage.com/', BASUBASA_ORPHAN_R2_ACCESS_KEY_ID: 'k',
  BASUBASA_ORPHAN_R2_SECRET_ACCESS_KEY: 's', BASUBASA_ORPHAN_R2_IMAGES_BUCKET: 'img-bucket', BASUBASA_ORPHAN_R2_REELS_BUCKET: 'reel-bucket'};

test('exit codes are fixed and distinct', () => {
  assert.deepEqual(rt.EXIT, {OK: 0, JOB_FAILURES: 1, CONFIG: 2, PREREQUISITE: 3, PRIVILEGE: 4, INTERRUPTED: 75});
  assert.equal(new Set(Object.values(rt.LOCK_KEYS)).size, 3);
});
test('subjectRef is a stable, non-reversible 16-hex digest (no raw account id in logs)', () => {
  const id = '11111111-1111-4111-8111-111111111111';
  assert.match(rt.subjectRef(id), /^[0-9a-f]{16}$/);
  assert.equal(rt.subjectRef(id), rt.subjectRef(id.toUpperCase()));
  assert.ok(!rt.subjectRef(id).includes('1111'));
});
test('bounded integers refuse out-of-range, signed and non-numeric values', () => {
  for (const v of ['0', '-1', '1e3', ' 5', '501', 'abc'])
    assert.equal(code(() => rt.boundedInt({X: v}, 'X', 1, 1, 500)), 'CONFIG_X', v);
  assert.equal(rt.boundedInt({}, 'X', 7, 1, 500), 7);
});
test('assertRestrictedLogin refuses the API role, other identities and over-privileged logins', () => {
  const base = {session_user: 'basubasa_erasure_login', rolsuper: false, rolbypassrls: false, rolcreaterole: false, rolcreatedb: false, rolreplication: false};
  assert.doesNotThrow(() => rt.assertRestrictedLogin(base, {expected: 'basubasa_erasure_login'}));
  assert.equal(code(() => rt.assertRestrictedLogin({...base, session_user: 'socialapp'}, {expected: 'socialapp'})), 'LOGIN_IS_FORBIDDEN_ROLE');
  assert.equal(code(() => rt.assertRestrictedLogin({...base, session_user: 'lab_erasure'}, {expected: 'basubasa_erasure_login'})), 'LOGIN_NOT_DEDICATED_IDENTITY');
  for (const k of ['rolsuper', 'rolbypassrls', 'rolcreaterole', 'rolcreatedb', 'rolreplication'])
    assert.equal(code(() => rt.assertRestrictedLogin({...base, [k]: true}, {expected: 'basubasa_erasure_login'})), 'LOGIN_OVER_PRIVILEGED', k);
});
test('G1 config: execute needs the env flag; foreign secrets and unknown arguments refused', () => {
  assert.equal(code(() => erasure.config({}, ['--execute'])), 'CONFIG_EXECUTE_NOT_ENABLED');
  assert.equal(code(() => erasure.config({JWT_ACCESS_SECRET: 'x'}, [])), 'CONFIG_FOREIGN_SECRET_PRESENT');
  assert.equal(code(() => erasure.config({}, ['--force'])), 'CONFIG_UNKNOWN_ARGUMENT');
  const c = erasure.config({BASUBASA_ACCOUNT_DELETION_EXECUTE: '1'}, ['--execute']);
  assert.equal(c.execute, true); assert.equal(c.batchSize, 200); assert.equal(c.expectedLogin, 'basubasa_erasure_login');
  assert.deepEqual(erasure.REQUIRED_FUNCTIONS.length, 3);
});
test('G2 config: key format, absolute inventory path, pinned SHA-256; lab inventory flag needs NODE_ENV=test', () => {
  const ok = {BASUBASA_DSR_EXPORT_KEY_HEX: 'a'.repeat(64), BASUBASA_DSR_INVENTORY_PATH: '/etc/basubasa/dsr/inv.json', BASUBASA_DSR_INVENTORY_SHA256: 'b'.repeat(64)};
  assert.equal(code(() => dsr.config({...ok, BASUBASA_DSR_EXPORT_KEY_HEX: 'zz'}, [])), 'CONFIG_DSR_EXPORT_KEY');
  assert.equal(code(() => dsr.config({...ok, BASUBASA_DSR_INVENTORY_PATH: 'inv.json'}, [])), 'CONFIG_DSR_INVENTORY_PATH');
  assert.equal(code(() => dsr.config({...ok, BASUBASA_DSR_INVENTORY_SHA256: 'x'}, [])), 'CONFIG_DSR_INVENTORY_SHA256');
  assert.equal(code(() => dsr.config({...ok, DB_PASSWORD: 'p'}, [])), 'CONFIG_FOREIGN_SECRET_PRESENT');
  assert.equal(code(() => dsr.config(ok, ['--execute'])), 'CONFIG_EXECUTE_NOT_ENABLED');
  assert.equal(dsr.config({...ok, BASUBASA_DSR_ALLOW_LAB_SYNTHETIC_INVENTORY: '1', NODE_ENV: 'staging'}, []).allowLabInventory, false);
  assert.equal(typeof dsr.config(ok, []).key, 'string');
  assert.deepEqual(Object.values(dsr.LOGINS), ['basubasa_dsr_export_reader', 'basubasa_dsr_export_writer', 'basubasa_dsr_export_worker']);
});
test('G3 storage: only https R2 endpoints; loopback double only with NODE_ENV=test and the explicit lab flag', () => {
  assert.equal(loadOrphanStorageConfig(ST).labDouble, false);
  for (const ep of ['http://abc.r2.cloudflarestorage.com/', 'https://evil.example.com/', 'https://abc.r2.cloudflarestorage.com/x',
                    'https://u:p@abc.r2.cloudflarestorage.com/', 'http://127.0.0.1:9000/'])
    assert.equal(code(() => loadOrphanStorageConfig({...ST, BASUBASA_ORPHAN_R2_ENDPOINT: ep})), 'ORPHAN_STORAGE_ENDPOINT_INVALID', ep);
  assert.equal(code(() => loadOrphanStorageConfig({...ST, BASUBASA_ORPHAN_R2_ENDPOINT: 'http://127.0.0.1:9000/', BASUBASA_ORPHAN_STORAGE_LAB_DOUBLE: '1'})), 'ORPHAN_STORAGE_ENDPOINT_INVALID');
  assert.equal(loadOrphanStorageConfig({...ST, BASUBASA_ORPHAN_R2_ENDPOINT: 'http://127.0.0.1:9000/', BASUBASA_ORPHAN_STORAGE_LAB_DOUBLE: '1', NODE_ENV: 'test'}).labDouble, true);
  assert.equal(code(() => loadOrphanStorageConfig({...ST, BASUBASA_ORPHAN_R2_IMAGES_BUCKET: ''})), 'ORPHAN_STORAGE_INCOMPLETE');
});
test('G3 config: web R2 keys refused, retention window >= 1 h, lease 30..3600', () => {
  assert.equal(code(() => orphan.config({...ST, R2_ACCESS_KEY_ID: 'web'}, [])), 'CONFIG_FOREIGN_SECRET_PRESENT');
  assert.equal(code(() => orphan.config({...ST, BASUBASA_ORPHAN_MIN_AGE_SECONDS: '3599'}, [])), 'CONFIG_BASUBASA_ORPHAN_MIN_AGE_SECONDS');
  assert.equal(code(() => orphan.config({...ST, BASUBASA_ORPHAN_LEASE_SECONDS: '29'}, [])), 'CONFIG_BASUBASA_ORPHAN_LEASE_SECONDS');
  const c = orphan.config(ST, []); assert.equal(c.minAgeSeconds, 86400); c.storage.destroy();
  assert.equal(orphan.REQUIRED.length, 3);
});
test('entrypoints as OS processes: invalid configuration exits 2 with one JSON refusal line and no connection attempt', () => {
  for (const [script, env] of [['accountErasureWorker.js', {BASUBASA_ERASURE_BATCH_SIZE: '0'}],
                               ['dsrExportJobWorker.js', {}], ['r2OrphanCleanupRun.js', {}]]) {
    const r = cp.spawnSync(process.execPath, [path.join(__dirname, '../backend/scripts', script)],
      {env: {PATH: process.env.PATH, ...env, DB_HOST: '/nonexistent-socket-dir', DB_NAME: 'x', DB_USER: 'x'}, encoding: 'utf8', timeout: 120000}); // SDK load on /mnt/c under full-suite load can exceed 20 s
    assert.equal(r.status, 2, script + ' ' + r.stdout + r.stderr);
    const line = JSON.parse(r.stdout.trim().split('\n').pop());
    assert.equal(line.event, 'run.refused'); assert.equal(line.exitCode, 2);
  }
});
