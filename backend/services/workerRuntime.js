'use strict';
// Shared runtime for dedicated background worker entrypoints (G1 erasure, G2 DSR export, G3 R2 orphan cleanup).
// No business logic lives here: only fail-closed configuration, database identity checks, a database-wide
// single-instance lock, graceful termination between bounded units of work, structured logs and exit codes.
// It never loads dotenv: workers take configuration only from their dedicated systemd EnvironmentFile.
const crypto = require('node:crypto');
const {Pool} = require('pg');
const {databaseConfig} = require('../config/database');

const EXIT = Object.freeze({
  OK: 0,             // completed, nothing to do, or another instance already holds the lock
  JOB_FAILURES: 1,   // at least one unit of work failed (others may have succeeded)
  CONFIG: 2,         // invalid or unsafe configuration; nothing was attempted
  PREREQUISITE: 3,   // required migration, capability or approval missing; nothing was attempted
  PRIVILEGE: 4,      // wrong or over-privileged database identity; nothing was attempted
  INTERRUPTED: 75,   // stopped by SIGTERM/SIGINT between units; remaining work continues next run
});
const LOCK_NAMESPACE = 58479;  // same namespace as the legacy scheduler, distinct keys per worker
const LOCK_KEYS = Object.freeze({erasure: 2101, dsr_export: 2102, r2_orphan: 2103});

class WorkerError extends Error {
  constructor(code, exitCode, message) {
    super(message || code); this.name = 'WorkerError'; this.code = code; this.exitCode = exitCode;
  }
}

function log(worker, event, fields = {}) {
  // One JSON object per line (journald). Callers pass identifiers and counts only: never row contents,
  // credentials or personal data. Account identifiers are logged only as subjectRef() digests.
  process.stdout.write(JSON.stringify({ts: new Date().toISOString(), worker, event, ...fields}) + '\n');
}
function subjectRef(id) {
  return crypto.createHash('sha256').update('basubasa-subject-ref-v1:' + String(id).toLowerCase()).digest('hex').slice(0, 16);
}

function boundedInt(env, name, fallback, min, max) {
  const raw = env[name] === undefined ? String(fallback) : env[name];
  if (typeof raw !== 'string' || !/^[0-9]{1,9}$/.test(raw)) throw new WorkerError('CONFIG_' + name, EXIT.CONFIG);
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new WorkerError('CONFIG_' + name, EXIT.CONFIG);
  return n;
}
function requireIdentifier(env, name, fallback) {
  const v = env[name] === undefined ? fallback : env[name];
  if (typeof v !== 'string' || !/^[a-z_][a-z0-9_]{2,62}$/.test(v)) throw new WorkerError('CONFIG_' + name, EXIT.CONFIG);
  return v;
}
// Least privilege at the process level: a worker refuses to start when its environment carries secrets that
// belong to another service (a shared env file), so a misconfigured host fails closed instead of silently
// holding extra authority.
function refuseForeignSecrets(env, names) {
  const present = names.filter(n => typeof env[n] === 'string' && env[n].length > 0);
  if (present.length) throw new WorkerError('CONFIG_FOREIGN_SECRET_PRESENT', EXIT.CONFIG, 'foreign secret variables: ' + present.join(','));
}

// Build a pg Pool for one dedicated login. `prefix` maps e.g. BASUBASA_DSR_READER_DB_USER onto DB_USER, while
// host/database/port stay shared. Validation is the reviewed backend/config/database.js.
function createPool(env, {prefix = '', max = 2, applicationName} = {}) {
  const view = {...env};
  if (prefix) {
    for (const k of ['DB_USER', 'DB_PASSWORD']) view[k] = env[prefix + k];
  }
  view.DB_POOL_MAX = String(max);
  let cfg;
  try { cfg = databaseConfig(view); } catch (e) { throw new WorkerError('CONFIG_' + (prefix || '') + 'DATABASE', EXIT.CONFIG, e.message); }
  if (cfg.password === undefined) delete cfg.password;
  const pool = new Pool({...cfg, application_name: applicationName || cfg.application_name});
  // An idle client dropping (server restart) must not crash the process; the next query fails instead.
  pool.on('error', e => log(applicationName || 'worker', 'pool.idle_error', {code: e.code || e.name || 'ERROR'}));
  return pool;
}

// Identity facts for the CURRENT login of one pool (one round trip, no table data).
async function identity(pool) {
  const r = await pool.query(`SELECT session_user::text AS session_user, current_user::text AS current_user,
      r.rolsuper, r.rolbypassrls, r.rolcreaterole, r.rolcreatedb, r.rolreplication, r.rolinherit,
      current_database()::text AS database, inet_server_addr() IS NULL AS unix_socket,
      current_setting('server_version_num')::int AS server_version_num
    FROM pg_catalog.pg_roles r WHERE r.rolname = session_user`);
  if (r.rowCount !== 1) throw new WorkerError('IDENTITY_UNVERIFIED', EXIT.PRIVILEGE);
  return r.rows[0];
}
function assertRestrictedLogin(id, {expected, forbidden = ['socialapp']} = {}) {
  if (id.rolsuper || id.rolbypassrls || id.rolcreaterole || id.rolcreatedb || id.rolreplication)
    throw new WorkerError('LOGIN_OVER_PRIVILEGED', EXIT.PRIVILEGE);
  if (forbidden.includes(id.session_user)) throw new WorkerError('LOGIN_IS_FORBIDDEN_ROLE', EXIT.PRIVILEGE);
  if (expected && id.session_user !== expected) throw new WorkerError('LOGIN_NOT_DEDICATED_IDENTITY', EXIT.PRIVILEGE);
}

// Database-wide single-instance lock on a dedicated connection held for the whole run. A crash drops the
// connection and releases the lock. Returns null when another instance holds it.
async function acquireInstanceLock(pool, key) {
  const client = await pool.connect();
  try {
    const r = await client.query('SELECT pg_catalog.pg_try_advisory_lock($1::int,$2::int) AS ok', [LOCK_NAMESPACE, key]);
    if (r.rows[0]?.ok !== true) { client.release(); return null; }
  } catch (e) { client.release(e); throw e; }
  return {async release() {
    try { await client.query('SELECT pg_catalog.pg_advisory_unlock($1::int,$2::int)', [LOCK_NAMESPACE, key]); client.release(); }
    catch (e) { client.release(e); }
  }};
}

// Graceful stop: the first SIGTERM/SIGINT only sets a flag checked between bounded units of work. The current
// unit (one short transaction or one object) completes; systemd TimeoutStopSec bounds the wait.
// BASUBASA_WORKER_MAX_RUNTIME_SECONDS (30..86400, default 900) is an internal deadline with the same graceful
// semantics, so a long run ends with exit 75 instead of being killed mid-unit by an external timeout.
function stopSignal(worker, env = process.env) {
  const state = {requested: false, signal: null};
  const onSignal = sig => {
    if (!state.requested) log(worker, 'stop.requested', {signal: sig});
    state.requested = true; state.signal = sig;
  };
  process.on('SIGTERM', onSignal); process.on('SIGINT', onSignal);
  const seconds = boundedInt(env, 'BASUBASA_WORKER_MAX_RUNTIME_SECONDS', 900, 30, 86400);
  const timer = setTimeout(() => onSignal('DEADLINE'), seconds * 1000);
  timer.unref();
  return state;
}

// Uniform main(): exit code from WorkerError, unexpected errors are JOB_FAILURES with a code only.
async function runMain(worker, fn) {
  let code = EXIT.OK;
  const pools = [];
  try { code = await fn(pools); }
  catch (e) {
    code = e instanceof WorkerError ? e.exitCode : EXIT.JOB_FAILURES;
    log(worker, 'run.refused', {code: e.code || e.name || 'ERROR', exitCode: code});
  } finally {
    await Promise.allSettled(pools.map(p => p.end()));
  }
  process.exitCode = code;
  return code;
}

module.exports = {EXIT, LOCK_KEYS, WorkerError, log, subjectRef, boundedInt, requireIdentifier,
  refuseForeignSecrets, createPool, identity, assertRestrictedLogin, acquireInstanceLock, stopSignal, runMain};
