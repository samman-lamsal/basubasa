'use strict';
// Retention cleanup for photos of deleted/expired posts and abandoned uploads (Privacy Policy s.6; SQL 96_photo_cleanup).
// One bounded run per invocation (systemd timer, daily). All eligibility and evidence rules live in PostgreSQL
// (basubasa_photo_cleanup_*_v1, minimum 30 days, holds/reports/notices/cases/child-safety always win).
//   node scripts/photoCleanupWorker.js            dry run: counts only, no changes
//   node scripts/photoCleanupWorker.js --execute  requires BASUBASA_PHOTO_CLEANUP_EXECUTE=1
// Step 1 tombstones eligible photos (DB). Step 2 erases each tombstoned file only after a fresh evidence re-check.
// Runs as OS user basubasa-api (write access to the media folder) with the dedicated DB login basubasa_photo_cleanup_login.
const fs = require('node:fs/promises');
const path = require('node:path');
const rt = require('../services/workerRuntime');
const W = 'photo-cleanup';
const LOCK_KEY = 2106; // 2101-2103 workerRuntime, 2104 operator alerts, 2105 image scan.
const ROOT = '/var/www/basubasa-media';
const KEY = /^posts\/images\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.webp$/;
const FOREIGN = ['JWT_ACCESS_SECRET', 'BASUBASA_READ_CAPABILITY_KEY_HEX', 'BASUBASA_AUTH_CAPABILITY_KEY_HEX', 'BASUBASA_EMAIL_OUTBOX_KEY',
  'BASUBASA_MEDIA_REVIEW_KEY_HEX', 'RESEND_API_KEY', 'BASUBASA_TURNSTILE_SECRET', 'BASUBASA_OPENAI_MODERATION_API_KEY',
  'BASUBASA_ARACHNID_PASSWORD', 'R2_SECRET_ACCESS_KEY'];

function config(env, argv) {
  rt.refuseForeignSecrets(env, FOREIGN);
  const execute = argv.includes('--execute');
  if (argv.some(a => a !== '--execute')) throw new rt.WorkerError('CONFIG_UNKNOWN_ARGUMENT', rt.EXIT.CONFIG);
  if (execute && env.BASUBASA_PHOTO_CLEANUP_EXECUTE !== '1') throw new rt.WorkerError('CONFIG_EXECUTE_NOT_ENABLED', rt.EXIT.CONFIG);
  return {
    execute,
    expectedLogin: rt.requireIdentifier(env, 'BASUBASA_PHOTO_CLEANUP_EXPECTED_LOGIN', 'basubasa_photo_cleanup_login'),
    batch: rt.boundedInt(env, 'BASUBASA_PHOTO_CLEANUP_BATCH', 50, 1, 200),
    days: rt.boundedInt(env, 'BASUBASA_PHOTO_CLEANUP_DAYS', 30, 30, 3650), // the database also refuses less than 30
    root: ROOT,
  };
}

// Erase one file: strict key shape, resolved path must stay inside the media root, never follow a final symlink.
async function eraseFile(root, key, unlink = fs.unlink, lstat = fs.lstat) {
  if (!KEY.test(key)) throw new rt.WorkerError('UNSAFE_OBJECT_KEY', rt.EXIT.JOB_FAILURES);
  const file = path.resolve(root, key);
  if (!file.startsWith(path.resolve(root) + path.sep)) throw new rt.WorkerError('UNSAFE_OBJECT_PATH', rt.EXIT.JOB_FAILURES);
  try {
    const st = await lstat(file);
    if (!st.isFile()) throw new rt.WorkerError('NOT_A_REGULAR_FILE', rt.EXIT.JOB_FAILURES);
    await unlink(file);
    return 'erased';
  } catch (e) {
    if (e && e.code === 'ENOENT') return 'already_gone';
    throw e;
  }
}

async function main(pools, env = process.env, argv = process.argv.slice(2), deps = {}) {
  const cfg = config(env, argv);
  const pool = deps.pool || rt.createPool(env, {max: 2, applicationName: 'basubasa-' + W}); pools.push(pool);
  const id = await rt.identity(pool);
  rt.assertRestrictedLogin(id, {expected: cfg.expectedLogin});
  const lock = await rt.acquireInstanceLock(pool, LOCK_KEY);
  if (!lock) { rt.log(W, 'run.skipped', {reason: 'INSTANCE_LOCKED'}); return rt.EXIT.OK; }
  try {
    const cand = await pool.query('SELECT media_id FROM public.basubasa_photo_cleanup_candidates_v1($1, $2)', [cfg.batch, cfg.days]);
    const pend = await pool.query('SELECT media_id, object_key FROM public.basubasa_photo_cleanup_pending_files_v1($1)', [cfg.batch]);
    rt.log(W, 'run.start', {mode: cfg.execute ? 'execute' : 'dry_run', login: id.session_user, eligible: cand.rowCount, files_pending: pend.rowCount});
    if (!cfg.execute) { rt.log(W, 'run.done', {mode: 'dry_run', mutated: false}); return rt.EXIT.OK; }
    let tombstoned = 0, erased = 0, preserved = 0, failed = 0;
    for (const {media_id} of cand.rows) {
      const r = await pool.query('SELECT public.basubasa_photo_cleanup_tombstone_v1($1, $2) AS k', [media_id, cfg.days]);
      if (r.rows[0]?.k) tombstoned++;
    }
    const files = await pool.query('SELECT media_id, object_key FROM public.basubasa_photo_cleanup_pending_files_v1($1)', [cfg.batch]);
    for (const {media_id, object_key} of files.rows) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const ok = (await client.query('SELECT public.basubasa_photo_cleanup_file_check_v1($1) AS ok', [media_id])).rows[0]?.ok === true;
        if (!ok) { await client.query('COMMIT'); preserved++; continue; }
        await eraseFile(deps.root || cfg.root, object_key, deps.unlink, deps.lstat); // inside the locked transaction
        await client.query('SELECT public.basubasa_photo_cleanup_file_done_v1($1)', [media_id]);
        await client.query('COMMIT'); erased++;
      } catch (e) {
        failed++; await client.query('ROLLBACK').catch(() => {});
        rt.log(W, 'file.failed', {code: String(e?.code || e?.message || 'Error').slice(0, 60)});
      } finally { client.release(); }
    }
    rt.log(W, 'run.done', {mode: 'execute', tombstoned, erased, preserved, failed});
    return failed ? rt.EXIT.JOB_FAILURES : rt.EXIT.OK;
  } finally { await lock.release(); }
}

if (require.main === module) rt.runMain(W, pools => main(pools));
module.exports = {main, config, eraseFile, KEY};
