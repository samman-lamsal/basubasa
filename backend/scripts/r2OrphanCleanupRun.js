'use strict';
// G3: R2 orphan cleanup worker entrypoint (REVIEW ONLY; rc basubasa-backend-rc-20261106-r9).
// Wires the accepted services/r2OrphanCleanupWorker.runOrphanCleanup to a scheduled, single-instance process.
// Database authority: the dedicated LOGIN basubasa_r2_orphan_login with SET-only membership in
// basubasa_r2_orphan_worker (Round 8); runOrphanCleanup issues SET LOCAL ROLE per transaction.
// Storage authority: services/r2OrphanStorageAdapter.js with its own BASUBASA_ORPHAN_R2_* credentials.
// All eligibility rules (age >= 1 h, never attached, no ledger history, no hold, revalidation under lock,
// exact size + SHA-256, conditional delete, confirming HEAD, durable outcome) live in the accepted SQL and
// service; this file adds bounded batches, graceful stop between batches, the instance lock and exit codes.
//
// Usage: node scripts/r2OrphanCleanupRun.js [--execute]   (without --execute: preflight + eligible count only)
const rt = require('../services/workerRuntime');
const {runOrphanCleanup, WORKER_ROLE} = require('../services/r2OrphanCleanupWorker');
const {createOrphanStorage, OrphanStorageConfigError} = require('../services/r2OrphanStorageAdapter');
const W = 'r2-orphan-cleanup';
const REQUIRED = ['public.basubasa_r2_orphan_claim_v1(integer,integer,integer)',
  'public.basubasa_r2_orphan_revalidate_v1(uuid,uuid,integer)',
  'public.basubasa_r2_orphan_record_v1(uuid,uuid,text,text)'];
const FOREIGN = ['JWT_ACCESS_SECRET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'BASUBASA_DSR_EXPORT_KEY_HEX',
  'BASUBASA_READ_CAPABILITY_KEY_HEX', 'BASUBASA_AUTH_CAPABILITY_KEY_HEX', 'RESEND_API_KEY'];

function config(env, argv) {
  rt.refuseForeignSecrets(env, FOREIGN);
  const execute = argv.includes('--execute');
  if (argv.some(a => a !== '--execute')) throw new rt.WorkerError('CONFIG_UNKNOWN_ARGUMENT', rt.EXIT.CONFIG);
  if (execute && env.BASUBASA_ORPHAN_CLEANUP_EXECUTE !== '1') throw new rt.WorkerError('CONFIG_EXECUTE_NOT_ENABLED', rt.EXIT.CONFIG);
  let storage;
  try { storage = createOrphanStorage(env); }
  catch (e) { if (e instanceof OrphanStorageConfigError) throw new rt.WorkerError(e.code, rt.EXIT.CONFIG); throw e; }
  return {execute, storage,
    expectedLogin: rt.requireIdentifier(env, 'BASUBASA_ORPHAN_EXPECTED_LOGIN', 'basubasa_r2_orphan_login'),
    // Same bounds as the SQL: age >= 3600 s (claim refuses less, 22023), lease 30..3600 s, batch 1..100.
    minAgeSeconds: rt.boundedInt(env, 'BASUBASA_ORPHAN_MIN_AGE_SECONDS', 86400, 3600, 30 * 86400),
    leaseSeconds: rt.boundedInt(env, 'BASUBASA_ORPHAN_LEASE_SECONDS', 300, 30, 3600),
    batchSize: rt.boundedInt(env, 'BASUBASA_ORPHAN_BATCH_SIZE', 25, 1, 100),
    maxBatches: rt.boundedInt(env, 'BASUBASA_ORPHAN_MAX_BATCHES', 4, 1, 100)};
}

async function preflight(pool, cfg) {
  const id = await rt.identity(pool);
  rt.assertRestrictedLogin(id, {expected: cfg.expectedLogin});
  const r = await pool.query(`SELECT
      (SELECT bool_and(to_regprocedure(f) IS NOT NULL) FROM unnest($1::text[]) f) AS installed,
      EXISTS (SELECT 1 FROM pg_roles WHERE rolname=$2) AS worker_role_exists,
      CASE WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname=$2) THEN pg_has_role(session_user,$2,'SET') ELSE false END AS can_set,
      CASE WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname=$2) THEN pg_has_role(session_user,$2,'USAGE') ELSE false END AS inherits,
      EXISTS (SELECT 1 FROM pg_roles WHERE rolname='socialapp') AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname=$2)
        AND pg_has_role('socialapp',$2,'MEMBER') AS api_is_member`, [REQUIRED, WORKER_ROLE]).then(x => x.rows[0]);
  if (!r.installed || !r.worker_role_exists) throw new rt.WorkerError('ORPHAN_MIGRATION_MISSING', rt.EXIT.PREREQUISITE);
  if (!r.can_set) throw new rt.WorkerError('ORPHAN_WORKER_ROLE_NOT_GRANTED', rt.EXIT.PRIVILEGE);
  // Round 8: SET-only membership. An inheriting login would hold worker authority outside SET ROLE.
  if (r.inherits) throw new rt.WorkerError('ORPHAN_LOGIN_MUST_BE_SET_ONLY', rt.EXIT.PRIVILEGE);
  if (r.api_is_member) throw new rt.WorkerError('API_ROLE_HOLDS_ORPHAN_CAPABILITY', rt.EXIT.PRIVILEGE);
  return id;
}

async function main(pools, env = process.env, argv = process.argv.slice(2)) {
  const cfg = config(env, argv);
  const stop = rt.stopSignal(W, env);
  const pool = rt.createPool(env, {max: 3, applicationName: 'basubasa-' + W}); pools.push(pool);
  try {
    const id = await preflight(pool, cfg);
    const lock = await rt.acquireInstanceLock(pool, rt.LOCK_KEYS.r2_orphan);
    if (!lock) { rt.log(W, 'run.skipped', {reason: 'INSTANCE_LOCKED'}); return rt.EXIT.OK; }
    try {
      rt.log(W, 'run.start', {mode: cfg.execute ? 'execute' : 'dry_run', login: id.session_user,
        minAgeSeconds: cfg.minAgeSeconds, batchSize: cfg.batchSize, labStorageDouble: cfg.storage.labDouble});
      if (!cfg.execute) { rt.log(W, 'run.done', {mode: 'dry_run', mutated: false}); return rt.EXIT.OK; }
      const totals = {claimed: 0, deleted: 0, absent: 0, blocked_object_changed: 0, blocked_digest_mismatch: 0,
        retry: 0, lease_lost: 0, not_eligible: 0, error: 0};
      for (let b = 0; b < cfg.maxBatches && !stop.requested; b++) {
        const res = await runOrphanCleanup({pool, storage: cfg.storage, limit: cfg.batchSize,
          minAgeSeconds: cfg.minAgeSeconds, leaseSeconds: cfg.leaseSeconds});
        totals.claimed += res.claimed;
        for (const r of res.results) {
          totals[r.outcome] = (totals[r.outcome] || 0) + 1;
          rt.log(W, 'orphan.attempt', {attempt: r.attemptId, outcome: r.outcome, ...(r.code ? {code: r.code} : {})});
        }
        if (res.claimed < cfg.batchSize) break; // queue drained
      }
      rt.log(W, 'run.done', {mode: 'execute', ...totals, stopped: stop.requested});
      if (totals.error) return rt.EXIT.JOB_FAILURES;
      if (stop.requested) return rt.EXIT.INTERRUPTED;
      return rt.EXIT.OK;
    } finally { await lock.release(); }
  } finally { cfg.storage.destroy(); }
}

if (require.main === module) rt.runMain(W, pools => main(pools));
module.exports = {main, config, REQUIRED};
