'use strict';
// G2: trusted DSR export worker entrypoint (REVIEW ONLY; rc basubasa-backend-rc-20261106-r9).
// Wires the accepted services/dsrExportWorker.runDsrExportJob (collector -> coverage check -> sealed staging)
// to a bounded, single-instance process with THREE separate database identities:
//   reader  basubasa_dsr_export_reader  REPEATABLE READ snapshot + catalog + job discovery (SELECT only)
//   writer  basubasa_dsr_export_writer  write-only staging definer + artifact-state probe (20261111)
//   worker  basubasa_dsr_export_worker  expiry cleanup definer (20261024_dsr_export_cleanup_security_definer)
// The API login never holds any of these. Plaintext exists only in memory inside runDsrExportJob.
//
// HARD GATE: the coverage inventory must be APPROVED, pinned by SHA-256 and match the INSTALLED schema
// (verified before any job). A synthetic 'LAB-SYNTHETIC-*' inventory is accepted only inside a disposable lab
// (NODE_ENV=test, BASUBASA_DSR_ALLOW_LAB_SYNTHETIC_INVENTORY=1, database basubasa_completion_lab on a Unix
// socket). The current production inventory is a draft (HANDOFF Â§7.4): this worker refuses it.
//
// Usage: node scripts/dsrExportJobWorker.js [--execute]   (without --execute: preflight + queue count only)
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const rt = require('../services/workerRuntime');
const {runDsrExportJob} = require('../services/dsrExportWorker');
const {verifyExportCoverage} = require('../services/dsrExportCoverage');
const {CATALOG_SQL} = require('../services/dsrSchemaCatalog');
const W = 'dsr-export';
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const LOGINS = Object.freeze({reader: 'basubasa_dsr_export_reader', writer: 'basubasa_dsr_export_writer',
  worker: 'basubasa_dsr_export_worker'}); // fixed by the definers' session_user checks
const FOREIGN = ['JWT_ACCESS_SECRET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'BASUBASA_ORPHAN_R2_ACCESS_KEY_ID',
  'BASUBASA_ORPHAN_R2_SECRET_ACCESS_KEY', 'BASUBASA_READ_CAPABILITY_KEY_HEX', 'BASUBASA_AUTH_CAPABILITY_KEY_HEX',
  'RESEND_API_KEY', 'DB_PASSWORD'];
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');

function config(env, argv) {
  rt.refuseForeignSecrets(env, FOREIGN);
  const execute = argv.includes('--execute');
  if (argv.some(a => a !== '--execute')) throw new rt.WorkerError('CONFIG_UNKNOWN_ARGUMENT', rt.EXIT.CONFIG);
  if (execute && env.BASUBASA_DSR_EXPORT_EXECUTE !== '1') throw new rt.WorkerError('CONFIG_EXECUTE_NOT_ENABLED', rt.EXIT.CONFIG);
  const keyHex = env.BASUBASA_DSR_EXPORT_KEY_HEX;
  if (typeof keyHex !== 'string' || !/^[0-9a-f]{64}$/i.test(keyHex)) throw new rt.WorkerError('CONFIG_DSR_EXPORT_KEY', rt.EXIT.CONFIG);
  const invPath = env.BASUBASA_DSR_INVENTORY_PATH, invSha = env.BASUBASA_DSR_INVENTORY_SHA256;
  if (typeof invPath !== 'string' || !path.isAbsolute(invPath)) throw new rt.WorkerError('CONFIG_DSR_INVENTORY_PATH', rt.EXIT.CONFIG);
  if (typeof invSha !== 'string' || !/^[a-f0-9]{64}$/.test(invSha)) throw new rt.WorkerError('CONFIG_DSR_INVENTORY_SHA256', rt.EXIT.CONFIG);
  // sealExport validates the key itself (dsrExportEnvelope.keyFromEnv): it takes the 64-hex string, not bytes.
  return {execute, key: keyHex.toLowerCase(), invPath, invSha,
    allowLabInventory: env.BASUBASA_DSR_ALLOW_LAB_SYNTHETIC_INVENTORY === '1' && env.NODE_ENV === 'test',
    maxJobs: rt.boundedInt(env, 'BASUBASA_DSR_MAX_JOBS', 5, 1, 50),
    cleanupLimit: rt.boundedInt(env, 'BASUBASA_DSR_CLEANUP_LIMIT', 50, 1, 100)};
}

function loadInventory(cfg) {
  let st;
  try { st = fs.lstatSync(cfg.invPath); } catch { throw new rt.WorkerError('DSR_INVENTORY_UNREADABLE', rt.EXIT.PREREQUISITE); }
  if (!st.isFile() || st.size > 8 * 1024 * 1024) throw new rt.WorkerError('DSR_INVENTORY_UNREADABLE', rt.EXIT.PREREQUISITE);
  const bytes = fs.readFileSync(cfg.invPath);
  if (sha256(bytes) !== cfg.invSha) throw new rt.WorkerError('DSR_INVENTORY_PIN_MISMATCH', rt.EXIT.PREREQUISITE);
  let inv;
  try { inv = JSON.parse(bytes.toString('utf8')); } catch { throw new rt.WorkerError('DSR_INVENTORY_MALFORMED', rt.EXIT.PREREQUISITE); }
  if (inv.schema !== 'basubasa-dsr-coverage-inventory-v1' || inv.status !== 'approved' ||
      typeof inv.approvalReference !== 'string' || !inv.approvalReference.trim())
    throw new rt.WorkerError('DSR_INVENTORY_NOT_APPROVED', rt.EXIT.PREREQUISITE);
  const synthetic = /^LAB-SYNTHETIC/i.test(inv.approvalReference.trim());
  // Source pins: the inventory names the exact source files it was approved against; recompute from disk.
  const pins = {};
  for (const rel of Object.keys(inv.sourcePins || {})) {
    if (!/^backend\/[A-Za-z0-9_./-]+\.js$/.test(rel) || rel.includes('..')) throw new rt.WorkerError('DSR_INVENTORY_MALFORMED', rt.EXIT.PREREQUISITE);
    try { pins[rel] = sha256(fs.readFileSync(path.join(REPO_ROOT, rel))); }
    catch { throw new rt.WorkerError('DSR_INVENTORY_SOURCE_MISSING', rt.EXIT.PREREQUISITE); }
  }
  return {bytes, inv, synthetic, coverage: {inventoryBytes: bytes, approvedInventorySha256: cfg.invSha, sourcePins: pins}};
}

async function preflight(pools, cfg, inventory) {
  const ids = {};
  for (const [role, pool] of Object.entries(pools)) {
    ids[role] = await rt.identity(pool);
    rt.assertRestrictedLogin(ids[role], {expected: LOGINS[role]});
    if (ids[role].rolinherit) throw new rt.WorkerError('LOGIN_MUST_BE_NOINHERIT', rt.EXIT.PRIVILEGE);
  }
  if (inventory.synthetic && !(cfg.allowLabInventory && ids.reader.database === 'basubasa_completion_lab' && ids.reader.unix_socket))
    throw new rt.WorkerError('DSR_INVENTORY_NOT_APPROVED', rt.EXIT.PREREQUISITE, 'synthetic inventory outside a disposable lab');
  // Separation: no login may read artifacts or hold another login's capability; none may be a role member.
  const sep = await pools.reader.query(`SELECT
      has_table_privilege($1,'public.basubasa_dsr_export_artifacts','SELECT') AS reader_reads_artifacts,
      has_table_privilege($2,'public.basubasa_dsr_export_artifacts','SELECT,INSERT,UPDATE,DELETE') AS writer_touches_artifacts,
      has_table_privilege($3,'public.basubasa_dsr_export_artifacts','SELECT,INSERT,UPDATE,DELETE') AS worker_touches_artifacts,
      to_regprocedure('public.basubasa_dsr_export_artifact_state_v1(uuid)') IS NOT NULL AS probe_installed,
      to_regprocedure('public.basubasa_dsr_export_stage_artifact(uuid,uuid,bytea,bytea,bytea,integer,character)') IS NOT NULL AS stage_installed,
      to_regprocedure('public.basubasa_dsr_export_cleanup_delete(integer)') IS NOT NULL AS cleanup_installed,
      EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid=m.member WHERE r.rolname = ANY($4::text[])) AS has_memberships,
      EXISTS (SELECT 1 FROM pg_roles WHERE rolname='socialapp') AND (
        has_function_privilege('socialapp','public.basubasa_dsr_export_stage_artifact(uuid,uuid,bytea,bytea,bytea,integer,character)','EXECUTE')
        OR has_function_privilege('socialapp','public.basubasa_dsr_export_cleanup_delete(integer)','EXECUTE')) AS api_holds_export_capability`,
    [LOGINS.reader, LOGINS.writer, LOGINS.worker, Object.values(LOGINS)]).then(r => r.rows[0]);
  if (!sep.stage_installed || !sep.cleanup_installed || !sep.probe_installed)
    throw new rt.WorkerError('DSR_MIGRATION_MISSING', rt.EXIT.PREREQUISITE);
  if (sep.reader_reads_artifacts || sep.writer_touches_artifacts || sep.worker_touches_artifacts || sep.has_memberships || sep.api_holds_export_capability)
    throw new rt.WorkerError('DSR_IDENTITY_SEPARATION_VIOLATED', rt.EXIT.PRIVILEGE);
  // Coverage against the INSTALLED schema before any job: every installed table and column must be classified.
  const catalog = (await pools.reader.query(CATALOG_SQL)).rows[0]?.catalog;
  const categories = {};
  for (const t of inventory.inv.tables || []) for (const c of t.categories || []) categories[c.name] = [];
  try { verifyExportCoverage({...inventory.coverage, observedCatalog: catalog, datasets: categories}); }
  catch (e) { throw new rt.WorkerError('DSR_INVENTORY_DOES_NOT_COVER_INSTALLED_SCHEMA', rt.EXIT.PREREQUISITE, e.message); }
  return ids;
}

async function pendingJobs(reader, limit) {
  // Only requests an administrator moved to 'processing' (authorization happens in the admin API).
  const r = await reader.query(`SELECT id, account_id FROM public.basubasa_data_subject_requests
     WHERE request_type IN ('access','portability') AND status='processing'
     ORDER BY created_at, id LIMIT $1`, [limit]);
  return r.rows;
}

async function main(poolList, env = process.env, argv = process.argv.slice(2)) {
  const cfg = config(env, argv);
  const inventory = loadInventory(cfg);
  const stop = rt.stopSignal(W, env);
  const pools = {
    reader: rt.createPool(env, {prefix: 'BASUBASA_DSR_READER_', max: 2, applicationName: 'basubasa-dsr-reader'}),
    writer: rt.createPool(env, {prefix: 'BASUBASA_DSR_WRITER_', max: 1, applicationName: 'basubasa-dsr-writer'}),
    worker: rt.createPool(env, {prefix: 'BASUBASA_DSR_WORKER_', max: 1, applicationName: 'basubasa-dsr-worker'}),
  };
  poolList.push(...Object.values(pools));
  await preflight(pools, cfg, inventory);
  const lock = await rt.acquireInstanceLock(pools.reader, rt.LOCK_KEYS.dsr_export);
  if (!lock) { rt.log(W, 'run.skipped', {reason: 'INSTANCE_LOCKED'}); return rt.EXIT.OK; }
  try {
    const jobs = await pendingJobs(pools.reader, cfg.maxJobs);
    rt.log(W, 'run.start', {mode: cfg.execute ? 'execute' : 'dry_run', processing: jobs.length,
      inventorySha256: cfg.invSha.slice(0, 16), syntheticInventory: inventory.synthetic});
    if (!cfg.execute) { rt.log(W, 'run.done', {mode: 'dry_run', mutated: false}); return rt.EXIT.OK; }
    const totals = {staged: 0, already_staged: 0, expired: 0, failed: 0, cleaned: 0};
    for (const job of jobs) {
      if (stop.requested) break;
      let outcome, code;
      try {
        const state = (await pools.writer.query('SELECT public.basubasa_dsr_export_artifact_state_v1($1::uuid) AS s', [job.id])).rows[0]?.s;
        if (state === 'staged') outcome = 'already_staged';
        else if (state === 'expired') outcome = 'expired'; // never re-stage: the purge worker removes it; admin decides
        else if (state === 'absent') {
          const r = await runDsrExportJob({readerPool: pools.reader, writerPool: pools.writer, requestId: job.id,
            accountId: job.account_id, key: cfg.key, coverage: inventory.coverage});
          outcome = r.existing ? 'already_staged' : 'staged'; // r.existing: lost-ack / concurrent duplicate (create-only)
        } else throw new rt.WorkerError('DSR_PROBE_RESULT_UNVERIFIED', rt.EXIT.JOB_FAILURES);
      } catch (e) { outcome = 'failed'; code = e.code || e.name || 'ERROR'; }
      totals[outcome]++;
      rt.log(W, 'dsr.job', {request: job.id, subject: rt.subjectRef(job.account_id), outcome, ...(code ? {code} : {})});
    }
    // Expired artifacts are purged through the worker definer (bounded; SKIP LOCKED).
    if (!stop.requested) {
      totals.cleaned = (await pools.worker.query('SELECT public.basubasa_dsr_export_cleanup_delete($1::integer) AS n', [cfg.cleanupLimit])).rows[0]?.n ?? 0;
    }
    rt.log(W, 'run.done', {mode: 'execute', ...totals, stopped: stop.requested});
    if (totals.failed) return rt.EXIT.JOB_FAILURES;
    if (stop.requested) return rt.EXIT.INTERRUPTED;
    return rt.EXIT.OK;
  } finally { await lock.release(); }
}

if (require.main === module) rt.runMain(W, pools => main(pools));
module.exports = {main, config, LOGINS};
