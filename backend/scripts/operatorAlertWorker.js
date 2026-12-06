'use strict';
// B-1 (REVIEW ONLY): operator alerts for legal notices. One bounded run per invocation (systemd timer, e.g. every 5 min).
//  1. Reconcile: every pending child_exploitation/terrorism notice gets exactly one 'urgent_notice' alert.
//  2. Overdue: pending notices older than the threshold get an 'overdue_notice' alert once per window
//     (urgent: every BASUBASA_ALERT_URGENT_OVERDUE_HOURS, default 12; others: every ..._STANDARD_..., default 72).
//  3. Deliver due alerts through the existing email transport; retry with backoff; after MAX attempts the alert is
//     'failed' (visible on the admin dashboard, retryable there). A stale 'sending' lease returns to 'pending'.
// Alerts never contain notice text, category labels, or reporter data: only the reference, priority and time.
// Intake never depends on this worker: a notice is stored even if alerting is down; the next run catches up.
//
// Usage: node scripts/operatorAlertWorker.js            (dry run: counts only, no writes, no email)
//        node scripts/operatorAlertWorker.js --execute  (requires BASUBASA_OPERATOR_ALERTS_EXECUTE=1)
const rt = require('../services/workerRuntime');
const W = 'operator-alerts';
const LOCK_KEY = 2104; // workerRuntime.LOCK_KEYS uses 2101-2103; 2104 is reserved here for this worker.
const URGENT = ['child_exploitation', 'terrorism'];
const PENDING = ['received', 'reviewing'];
const FOREIGN = ['JWT_ACCESS_SECRET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'BASUBASA_DSR_EXPORT_KEY_HEX',
  'BASUBASA_READ_CAPABILITY_KEY_HEX', 'BASUBASA_AUTH_CAPABILITY_KEY_HEX', 'BASUBASA_EMAIL_OUTBOX_KEY',
  'BASUBASA_ORPHAN_R2_ACCESS_KEY_ID', 'BASUBASA_ORPHAN_R2_SECRET_ACCESS_KEY'];

function config(env, argv) {
  rt.refuseForeignSecrets(env, FOREIGN);
  const execute = argv.includes('--execute');
  if (argv.some(a => a !== '--execute')) throw new rt.WorkerError('CONFIG_UNKNOWN_ARGUMENT', rt.EXIT.CONFIG);
  if (execute && env.BASUBASA_OPERATOR_ALERTS_EXECUTE !== '1') throw new rt.WorkerError('CONFIG_EXECUTE_NOT_ENABLED', rt.EXIT.CONFIG);
  const transport = env.BASUBASA_ALERT_TRANSPORT || 'email';
  if (!['email', 'lab-capture', 'lab-fail'].includes(transport)) throw new rt.WorkerError('CONFIG_ALERT_TRANSPORT', rt.EXIT.CONFIG);
  // Lab transports exist only to test delivery and failure without a provider. Never allowed outside development.
  if (transport !== 'email' && env.NODE_ENV !== 'development') throw new rt.WorkerError('CONFIG_LAB_TRANSPORT_FORBIDDEN', rt.EXIT.CONFIG);
  const to = env.BASUBASA_OPERATOR_ALERT_TO || '';
  if (execute && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) throw new rt.WorkerError('CONFIG_OPERATOR_ALERT_TO', rt.EXIT.CONFIG);
  if (execute && transport === 'email' && !env.EMAIL_FROM) throw new rt.WorkerError('CONFIG_EMAIL_FROM', rt.EXIT.CONFIG);
  const base = env.PUBLIC_BASE_URL || '';
  if (execute && !/^https:\/\/[^/?#]+\/?$/.test(base) && env.NODE_ENV !== 'development') throw new rt.WorkerError('CONFIG_PUBLIC_BASE_URL', rt.EXIT.CONFIG);
  return {
    execute, transport, to, base: base.replace(/\/$/, ''), captureFile: env.BASUBASA_ALERT_CAPTURE_FILE || '',
    expectedLogin: rt.requireIdentifier(env, 'BASUBASA_ALERT_EXPECTED_LOGIN', 'basubasa_alert_login'),
    urgentHours: rt.boundedInt(env, 'BASUBASA_ALERT_URGENT_OVERDUE_HOURS', 12, 1, 168),
    standardHours: rt.boundedInt(env, 'BASUBASA_ALERT_STANDARD_OVERDUE_HOURS', 72, 1, 720),
    maxAttempts: rt.boundedInt(env, 'BASUBASA_ALERT_MAX_ATTEMPTS', 8, 1, 50),
    batch: rt.boundedInt(env, 'BASUBASA_ALERT_BATCH', 20, 1, 200),
    leaseSeconds: rt.boundedInt(env, 'BASUBASA_ALERT_LEASE_SECONDS', 120, 30, 3600),
  };
}

async function counts(pool) {
  const r = await pool.query(`SELECT
      (SELECT count(*)::int FROM public.basubasa_illegal_content_reports n
        WHERE n.status = ANY($1) AND n.illegality_category = ANY($2)
          AND NOT EXISTS (SELECT 1 FROM public.basubasa_operator_alerts a WHERE a.notice_id=n.id AND a.kind='urgent_notice')) AS unqueued_urgent,
      (SELECT count(*)::int FROM public.basubasa_operator_alerts WHERE state='pending') AS pending,
      (SELECT count(*)::int FROM public.basubasa_operator_alerts WHERE state='failed') AS failed`, [PENDING, URGENT]);
  return r.rows[0];
}

async function reconcile(pool, cfg) {
  const urgent = await pool.query(`INSERT INTO public.basubasa_operator_alerts (notice_id, kind, window_start)
      SELECT n.id, 'urgent_notice', n.created_at FROM public.basubasa_illegal_content_reports n
       WHERE n.status = ANY($1) AND n.illegality_category = ANY($2)
      ON CONFLICT (notice_id, kind, window_start) DO NOTHING`, [PENDING, URGENT]);
  // Overdue windows are aligned to the notice's own creation time, so each notice gets one reminder per window.
  const overdue = await pool.query(`INSERT INTO public.basubasa_operator_alerts (notice_id, kind, window_start)
      SELECT n.id, 'overdue_notice',
             n.created_at + (floor(extract(epoch FROM clock_timestamp() - n.created_at) / (h.hours * 3600)) * h.hours) * interval '1 hour'
        FROM public.basubasa_illegal_content_reports n
        CROSS JOIN LATERAL (SELECT CASE WHEN n.illegality_category = ANY($2) THEN $3::int ELSE $4::int END AS hours) h
       WHERE n.status = ANY($1) AND n.created_at <= clock_timestamp() - h.hours * interval '1 hour'
      ON CONFLICT (notice_id, kind, window_start) DO NOTHING`, [PENDING, URGENT, cfg.urgentHours, cfg.standardHours]);
  const stale = await pool.query(`UPDATE public.basubasa_operator_alerts SET state='pending', lease_expires_at=NULL,
        last_error_class='LEASE_EXPIRED_OUTCOME_UNKNOWN'
       WHERE state='sending' AND lease_expires_at < clock_timestamp()`);
  return {urgent: urgent.rowCount, overdue: overdue.rowCount, stale: stale.rowCount};
}

function message(cfg, alert) {
  const urgent = alert.kind === 'urgent_notice' || URGENT.includes(alert.illegality_category);
  const subject = alert.kind === 'urgent_notice' ? 'Basubasa: urgent legal notice needs review'
    : `Basubasa: ${urgent ? 'urgent ' : ''}legal notice overdue for review`;
  const text = [
    'A legal notice on Basubasa needs review.',
    `Reference: ${alert.notice_id}`,
    `Priority: ${urgent ? 'URGENT' : 'standard'}`,
    `Received: ${new Date(alert.created_at).toISOString()}`,
    `Open: ${cfg.base || '<PUBLIC_BASE_URL>'}/admin/legal-notices`,
    '',
    'By design this email contains no notice content and no reporter details. Review them only in the admin dashboard.',
  ].join('\n');
  return {to: cfg.to, subject, text};
}

async function send(cfg, msg) {
  if (cfg.transport === 'lab-fail') throw Object.assign(new Error('LAB_FORCED_FAILURE'), {code: 'LAB_FORCED_FAILURE'});
  if (cfg.transport === 'lab-capture') {
    if (cfg.captureFile) require('node:fs').appendFileSync(cfg.captureFile, JSON.stringify({at: new Date().toISOString(), ...msg}) + '\n');
    return {provider: 'lab-capture', id: 'lab-' + Date.now()};
  }
  return require('../services/emailTransport').deliver(msg);
}

async function deliver(pool, cfg, stop) {
  const totals = {sent: 0, retry: 0, failed: 0};
  for (let i = 0; i < cfg.batch && !stop.requested; i++) {
    const claim = await pool.query(`WITH c AS (
        SELECT a.id FROM public.basubasa_operator_alerts a
         WHERE a.state='pending' AND a.next_attempt_at <= clock_timestamp()
         ORDER BY a.next_attempt_at, a.id LIMIT 1 FOR UPDATE SKIP LOCKED)
      UPDATE public.basubasa_operator_alerts a SET state='sending', attempts=a.attempts+1,
             lease_expires_at=clock_timestamp() + $1 * interval '1 second'
        FROM c WHERE a.id=c.id
      RETURNING a.id, a.notice_id, a.kind, a.attempts,
        (SELECT created_at FROM public.basubasa_illegal_content_reports WHERE id=a.notice_id) AS created_at,
        (SELECT illegality_category FROM public.basubasa_illegal_content_reports WHERE id=a.notice_id) AS illegality_category`,
      [cfg.leaseSeconds]);
    if (!claim.rowCount) break;
    const alert = claim.rows[0];
    try {
      const r = await send(cfg, message(cfg, alert));
      await pool.query(`UPDATE public.basubasa_operator_alerts SET state='sent', sent_at=clock_timestamp(),
          lease_expires_at=NULL, last_error_class=NULL, provider_message_id=$2 WHERE id=$1 AND state='sending'`,
        [alert.id, String(r && r.id || '').slice(0, 200) || null]);
      totals.sent++;
      rt.log(W, 'alert.sent', {alert: alert.id, kind: alert.kind, attempts: alert.attempts});
    } catch (e) {
      const errorClass = String(e.code || e.name || 'SEND_FAILED').replace(/[^A-Za-z0-9_]/g, '_').slice(0, 60);
      const final = alert.attempts >= cfg.maxAttempts;
      await pool.query(`UPDATE public.basubasa_operator_alerts SET state=$2, lease_expires_at=NULL, last_error_class=$3,
          next_attempt_at=clock_timestamp() + least(power(2, $4)::int, 360) * interval '1 minute'
        WHERE id=$1 AND state='sending'`, [alert.id, final ? 'failed' : 'pending', errorClass, alert.attempts]);
      if (final) totals.failed++; else totals.retry++;
      rt.log(W, final ? 'alert.failed' : 'alert.retry', {alert: alert.id, kind: alert.kind, attempts: alert.attempts, error: errorClass});
    }
  }
  return totals;
}

async function main(pools, env = process.env, argv = process.argv.slice(2)) {
  const cfg = config(env, argv);
  const stop = rt.stopSignal(W, env);
  const pool = rt.createPool(env, {max: 2, applicationName: 'basubasa-' + W}); pools.push(pool);
  const id = await rt.identity(pool);
  rt.assertRestrictedLogin(id, {expected: cfg.expectedLogin});
  const lock = await rt.acquireInstanceLock(pool, LOCK_KEY);
  if (!lock) { rt.log(W, 'run.skipped', {reason: 'INSTANCE_LOCKED'}); return rt.EXIT.OK; }
  try {
    const before = await counts(pool);
    rt.log(W, 'run.start', {mode: cfg.execute ? 'execute' : 'dry_run', login: id.session_user, ...before});
    if (!cfg.execute) { rt.log(W, 'run.done', {mode: 'dry_run', mutated: false}); return rt.EXIT.OK; }
    const rec = await reconcile(pool, cfg);
    const del = await deliver(pool, cfg, stop);
    const after = await counts(pool);
    rt.log(W, 'run.done', {mode: 'execute', queued_urgent: rec.urgent, queued_overdue: rec.overdue, stale_released: rec.stale, ...del, ...after});
    // Exit non-zero while any alert is in the failed state, so the unit shows as failed and monitoring notices it.
    return after.failed > 0 ? rt.EXIT.JOB_FAILURES : rt.EXIT.OK;
  } finally { await lock.release(); }
}

if (require.main === module) rt.runMain(W, pools => main(pools));
module.exports = {main, config, message, URGENT};
