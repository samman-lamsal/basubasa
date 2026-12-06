'use strict';
// M-2 (media phase): production IMAGE safety scan cycle. One bounded run per invocation (systemd timer, every 2 min).
// Runs services/mediaSafetyWorker.runOne (OpenAI omni-moderation) for up to BASUBASA_SCAN_BATCH queued local images.
// Video is not enabled in production, so this runner never claims video jobs (scripts/mediaSafetyRunOnce.js would).
//
// Safety properties (all unchanged from the reviewed worker):
//  * a scan result never publishes anything: a person must still approve (public_delivery_status stays 'pending');
//  * a 'sexual/minors' signal is written as 'review' and the SECURITY DEFINER trigger basubasa_scan_child_enforce
//    (D32) quarantines + escalates inside the same transaction; if that fails, the result is not saved (fail closed);
//  * no image bytes, URLs or user data are logged; the in-memory copy is zeroed after the API call.
// Identity: must run as the dedicated restricted login (default basubasa_media_scan_login), never the web login.
const rt = require('../services/workerRuntime');
const W = 'media-image-scan';
const LOCK_KEY = 2105; // 2101-2103 workerRuntime, 2104 operator alerts.
const FOREIGN = ['JWT_ACCESS_SECRET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'BASUBASA_DSR_EXPORT_KEY_HEX',
  'BASUBASA_READ_CAPABILITY_KEY_HEX', 'BASUBASA_AUTH_CAPABILITY_KEY_HEX', 'BASUBASA_EMAIL_OUTBOX_KEY',
  'BASUBASA_MEDIA_REVIEW_KEY_HEX', 'RESEND_API_KEY', 'BASUBASA_TURNSTILE_SECRET'];

function config(env, argv) {
  rt.refuseForeignSecrets(env, FOREIGN);
  if (argv.length) throw new rt.WorkerError('CONFIG_UNKNOWN_ARGUMENT', rt.EXIT.CONFIG);
  if (env.BASUBASA_IMAGE_SCAN_EXECUTE !== '1') throw new rt.WorkerError('CONFIG_EXECUTE_NOT_ENABLED', rt.EXIT.CONFIG);
  return {
    expectedLogin: rt.requireIdentifier(env, 'BASUBASA_SCAN_EXPECTED_LOGIN', 'basubasa_media_scan_login'),
    batch: rt.boundedInt(env, 'BASUBASA_SCAN_BATCH', 10, 1, 50),
    retryAfterMinutes: rt.boundedInt(env, 'BASUBASA_HASH_RETRY_AFTER_MINUTES', 10, 1, 1440),
  };
}

// M-4: images whose AI scan is clear but whose specialised hash check failed (provider outage) or is missing are
// re-queued for a full re-scan. They stay undeliverable until a fresh 'no_match' on the same bytes is recorded.
async function requeueHashRetries(pool, cfg) {
  const c = await pool.query('SELECT public.basubasa_media_hash_retry_candidates_v1(5, make_interval(mins => $1::int)) AS id',
    [cfg.retryAfterMinutes]);
  let n = 0;
  for (const {id} of c.rows) {
    const u = await pool.query(`UPDATE media_safety_jobs SET status = 'queued', attempts = 0, next_attempt_at = NOW(),
        lease_expires_at = NULL, completed_at = NULL, model_provider = NULL, model_version = NULL,
        result_summary = '{}'::jsonb, last_error_code = NULL, updated_at = NOW()
      WHERE media_id = $1 AND status = 'clear'`, [id]);
    n += u.rowCount;
  }
  return n;
}

// The worker reports progress with console.log/console.warn (including media ids). Keep that out of the journal and
// only learn whether the queue was empty.
async function quietly(fn) {
  const saved = [console.log, console.warn]; let idle = false;
  console.log = m => { if (m === 'NO ELIGIBLE JOBS') idle = true; }; console.warn = () => {};
  try { await fn(); return {idle}; } finally { [console.log, console.warn] = saved; }
}

async function main(pools, env = process.env, argv = process.argv.slice(2), deps = {}) {
  const cfg = config(env, argv);
  const pool = deps.pool || require('../db'); pools.push(pool);
  const worker = deps.worker || require('../services/mediaSafetyWorker');
  const id = await rt.identity(pool);
  rt.assertRestrictedLogin(id, {expected: cfg.expectedLogin});
  const lock = await rt.acquireInstanceLock(pool, LOCK_KEY);
  if (!lock) { rt.log(W, 'run.skipped', {reason: 'INSTANCE_LOCKED'}); return rt.EXIT.OK; }
  let scanned = 0, failed = 0;
  try {
    rt.log(W, 'run.start', {login: id.session_user, batch: cfg.batch});
    const requeued = await requeueHashRetries(pool, cfg);
    if (requeued) rt.log(W, 'hash.retry_requeued', {count: requeued});
    for (let i = 0; i < cfg.batch; i++) {
      let r;
      try { r = await quietly(() => worker.runOne(deps.moderateImage ? {moderateImage: deps.moderateImage} : {})); }
      catch (e) { failed++; rt.log(W, 'scan.failed', {code: String(e?.code || e?.message || 'ScanError').slice(0, 60)}); continue; }
      if (r.idle) break;
      scanned++;
    }
    rt.log(W, 'run.done', {scanned, failed});
    return failed ? rt.EXIT.JOB_FAILURES : rt.EXIT.OK;
  } finally { await lock.release(); }
}

if (require.main === module) rt.runMain(W, pools => main(pools));
module.exports = {main, config};
