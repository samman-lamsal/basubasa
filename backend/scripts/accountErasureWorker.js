'use strict';
// G1: batched account-erasure worker entrypoint (REVIEW ONLY; rc basubasa-backend-rc-20261106-r9).
// Drives the accepted services/accountDeletionSafe.eraseInBatches one bounded slice per call, so a stop request
// takes effect between slices. It never calls deleteOne directly: when the batched migrations are missing,
// eraseInBatches returns BATCH_UNAVAILABLE and this worker fails closed (exit 3) instead of falling back to the
// single-transaction path. Every slice re-locks the account, re-checks retention blockers and legal holds,
// and applies the HIDE policy for other users' comments (all inside the accepted service).
//
// Usage: node scripts/accountErasureWorker.js [--execute]
//   without --execute: dry run (prerequisite, identity and queue checks only; no mutation).
//   --execute additionally requires BASUBASA_ACCOUNT_DELETION_EXECUTE=1.
const rt = require('../services/workerRuntime');
const {eraseInBatches} = require('../services/accountDeletionSafe');
const W = 'account-erasure';

const REQUIRED_FUNCTIONS = [
  'public.basubasa_account_erasure_hide_v1(uuid)',
  'public.basubasa_account_erasure_batch_v1(uuid,integer)',
  'public.basubasa_account_erasure_story_batch_v1(uuid,integer)',
];
// Secrets that belong to other services; their presence means a shared env file.
const FOREIGN = ['JWT_ACCESS_SECRET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'BASUBASA_DSR_EXPORT_KEY_HEX',
  'BASUBASA_ORPHAN_R2_ACCESS_KEY_ID', 'BASUBASA_ORPHAN_R2_SECRET_ACCESS_KEY', 'BASUBASA_READ_CAPABILITY_KEY_HEX',
  'BASUBASA_AUTH_CAPABILITY_KEY_HEX', 'RESEND_API_KEY'];

function config(env, argv) {
  rt.refuseForeignSecrets(env, FOREIGN);
  const execute = argv.includes('--execute');
  if (execute && env.BASUBASA_ACCOUNT_DELETION_EXECUTE !== '1') throw new rt.WorkerError('CONFIG_EXECUTE_NOT_ENABLED', rt.EXIT.CONFIG);
  const unknown = argv.filter(a => a !== '--execute');
  if (unknown.length) throw new rt.WorkerError('CONFIG_UNKNOWN_ARGUMENT', rt.EXIT.CONFIG);
  return {
    execute,
    expectedLogin: rt.requireIdentifier(env, 'BASUBASA_ERASURE_EXPECTED_LOGIN', 'basubasa_erasure_login'),
    batchSize: rt.boundedInt(env, 'BASUBASA_ERASURE_BATCH_SIZE', 200, 1, 500),
    maxSlicesPerAccount: rt.boundedInt(env, 'BASUBASA_ERASURE_MAX_SLICES_PER_ACCOUNT', 200, 1, 10000),
    maxAccounts: rt.boundedInt(env, 'BASUBASA_ERASURE_MAX_ACCOUNTS', 10, 1, 100),
  };
}

async function preflight(pool, cfg) {
  const id = await rt.identity(pool);
  rt.assertRestrictedLogin(id, {expected: cfg.expectedLogin});
  const fns = await pool.query(`SELECT f AS name, to_regprocedure(f) IS NOT NULL AS installed,
      CASE WHEN to_regprocedure(f) IS NULL THEN false ELSE has_function_privilege(current_user, to_regprocedure(f), 'EXECUTE') END AS executable,
      CASE WHEN to_regprocedure(f) IS NULL OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='socialapp') THEN false
           ELSE has_function_privilege('socialapp', to_regprocedure(f), 'EXECUTE') END AS api_executable
    FROM unnest($1::text[]) AS f`, [REQUIRED_FUNCTIONS]);
  const missing = fns.rows.filter(r => !r.installed).map(r => r.name);
  if (missing.length) throw new rt.WorkerError('ERASURE_MIGRATION_MISSING', rt.EXIT.PREREQUISITE, missing.join(','));
  if (fns.rows.some(r => !r.executable)) throw new rt.WorkerError('ERASURE_CAPABILITY_NOT_GRANTED', rt.EXIT.PRIVILEGE);
  // The API role must never hold erasure authority (HANDOFF §2 item 4).
  if (fns.rows.some(r => r.api_executable)) throw new rt.WorkerError('API_ROLE_HOLDS_ERASURE_CAPABILITY', rt.EXIT.PRIVILEGE);
  return id;
}

async function dueAccounts(pool, limit) {
  const r = await pool.query(`SELECT id FROM public.accounts WHERE status='pending_deletion'
      AND deletion_requested_at IS NOT NULL AND deletion_requested_at <= now() - interval '30 days'
    ORDER BY deletion_requested_at, id LIMIT $1`, [limit]);
  return r.rows.map(x => x.id);
}

async function eraseAccount(pool, accountId, cfg, stop) {
  // One slice per call: eraseInBatches(..., {maxBatches: 1}) returns BATCH_LIMIT_REACHED_RESUME_LATER while
  // slices remain, and runs the final deleteOne only after the batched slices report READY.
  for (let slices = 1; slices <= cfg.maxSlicesPerAccount; slices++) {
    const step = await eraseInBatches(pool, accountId, {batchSize: cfg.batchSize, maxBatches: 1});
    if (step.status !== 'BATCH_LIMIT_REACHED_RESUME_LATER') return {status: step.status, slices};
    rt.log(W, 'erasure.slice', {subject: rt.subjectRef(accountId), slice: slices});
    if (stop.requested) return {status: 'INTERRUPTED_RESUME_LATER', slices};
  }
  return {status: 'SLICE_LIMIT_REACHED_RESUME_LATER', slices: cfg.maxSlicesPerAccount};
}

async function main(pools, env = process.env, argv = process.argv.slice(2)) {
  const cfg = config(env, argv);
  const stop = rt.stopSignal(W, env);
  const pool = rt.createPool(env, {max: 3, applicationName: 'basubasa-' + W}); pools.push(pool);
  const id = await preflight(pool, cfg);
  const lock = await rt.acquireInstanceLock(pool, rt.LOCK_KEYS.erasure);
  if (!lock) { rt.log(W, 'run.skipped', {reason: 'INSTANCE_LOCKED'}); return rt.EXIT.OK; }
  try {
    const due = await dueAccounts(pool, cfg.maxAccounts);
    rt.log(W, 'run.start', {mode: cfg.execute ? 'execute' : 'dry_run', login: id.session_user, due: due.length,
      batchSize: cfg.batchSize});
    if (!cfg.execute) { rt.log(W, 'run.done', {mode: 'dry_run', due: due.length, mutated: false}); return rt.EXIT.OK; }
    const totals = {erased: 0, deferred: 0, resume_later: 0, skipped: 0, failed: 0, unavailable: 0};
    for (const accountId of due) {
      if (stop.requested) break;
      let result;
      try { result = await eraseAccount(pool, accountId, cfg, stop); }
      catch (e) { result = {status: 'FAILED', code: e.code || e.name || 'ERROR'}; }
      const s = result.status;
      if (s.startsWith('DELETED_QUEUED_')) totals.erased++;
      else if (s.startsWith('DEFERRED_')) totals.deferred++;
      else if (s.endsWith('RESUME_LATER')) totals.resume_later++;
      else if (s === 'SKIPPED_NOT_DUE') totals.skipped++;
      else if (s === 'BATCH_UNAVAILABLE') totals.unavailable++;
      else totals.failed++;
      rt.log(W, 'erasure.account', {subject: rt.subjectRef(accountId), status: s, slices: result.slices || 0,
        ...(result.code ? {code: result.code} : {})});
      if (s === 'BATCH_UNAVAILABLE') break; // migration vanished mid-run: stop, never fall back
    }
    rt.log(W, 'run.done', {mode: 'execute', ...totals, stopped: stop.requested});
    if (totals.unavailable) return rt.EXIT.PREREQUISITE;
    if (totals.failed) return rt.EXIT.JOB_FAILURES;
    if (stop.requested) return rt.EXIT.INTERRUPTED;
    return rt.EXIT.OK;
  } finally { await lock.release(); }
}

if (require.main === module) rt.runMain(W, pools => main(pools));
module.exports = {main, config, REQUIRED_FUNCTIONS};
