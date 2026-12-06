'use strict';
require('dotenv').config();
const pool = require('../db');
const { logError: logFailureSafely, record: safeErrorRecord } = require('../services/safeErrorLog');

/**
 * Data Retention Worker
 * Enforces configured retention windows from public.basubasa_retention_policies.
 *
 * Safety properties:
 * 1. Dry-run by default. Explicitly requires BASUBASA_RETENTION_EXECUTE === '1' to mutate.
 * 2. Uses bounded batching (LIMIT 100) and FOR UPDATE SKIP LOCKED to prevent lock contention.
 * 3. Never purges active, pending, or under-hold records.
 * 4. Logs summary counts for auditability.
 */
async function runRetentionSweep(clientOrPool, options = {}) {
  const execute = options.execute ?? (process.env.BASUBASA_RETENTION_EXECUTE === '1');
  const db = clientOrPool || pool;

  const summary = {
    mode: execute ? 'EXECUTE' : 'DRY_RUN',
    timestamp: new Date().toISOString(),
    policiesEvaluated: 0,
    sessionsPurged: 0,
    noncesPurged: 0,
    createReceiptsPurged: 0,
    errors: []
  };

  try {
    // 1. Load active retention policies
    const policiesRes = await db.query(
      `SELECT data_category, retention_days FROM public.basubasa_retention_policies`
    );
    const policies = new Map(policiesRes.rows.map(r => [r.data_category, r.retention_days]));
    summary.policiesEvaluated = policies.size;

    // 2. Expired & Revoked Sessions
    const sessionDays = policies.get('session_tokens') || 90;
    const sessionQuery = `
      SELECT id FROM public.sessions
      WHERE (revoked_at IS NOT NULL AND revoked_at < NOW() - make_interval(days => $1))
         OR (expires_at < NOW() - make_interval(days => $1))
      ORDER BY id LIMIT 100
    `;
    const sessionCandidates = await db.query(sessionQuery, [sessionDays]);
    summary.sessionCandidates = sessionCandidates.rowCount;

    if (execute && sessionCandidates.rowCount > 0) {
      const purgeSessions = await db.query(`
        WITH target AS (
          SELECT id FROM public.sessions
          WHERE (revoked_at IS NOT NULL AND revoked_at < NOW() - make_interval(days => $1))
             OR (expires_at < NOW() - make_interval(days => $1))
          ORDER BY id LIMIT 100
          FOR UPDATE SKIP LOCKED
        )
        DELETE FROM public.sessions s
        USING target
        WHERE s.id = target.id
        RETURNING s.id
      `, [sessionDays]);
      summary.sessionsPurged = purgeSessions.rowCount;
    }

    // 3. Expired Collector Nonces — one bounded batch per sweep.
    // No unbounded DELETE and no requirement to lock unrelated nonce rows.
    const nonceCandidates = await db.query(`
      SELECT nonce FROM public.basubasa_collector_nonces
      WHERE expires_at < NOW() - INTERVAL '10 minutes'
      ORDER BY expires_at, nonce LIMIT 100
    `);
    summary.nonceCandidates = nonceCandidates.rowCount;
    summary.nonceCandidateCountCapped = nonceCandidates.rowCount === 100;

    if (execute && nonceCandidates.rowCount > 0) {
      const purgeNonces = await db.query(`
        WITH target AS (
          SELECT nonce FROM public.basubasa_collector_nonces
          WHERE expires_at < NOW() - INTERVAL '10 minutes'
          ORDER BY expires_at, nonce LIMIT 100
          FOR UPDATE SKIP LOCKED
        )
        DELETE FROM public.basubasa_collector_nonces n USING target
        WHERE n.nonce = target.nonce
        RETURNING n.nonce
      `);
      summary.noncesPurged = purgeNonces.rowCount;
    }

    // Minimal retry metadata only; never content, media or evidence holds.
    // Seven-day storage horizon exceeds every operation's retry window.
    // UUIDv7 embedded time prevents deleted receipts from reopening old keys.
    const receipts = await db.query(`SELECT account_id,request_key
      FROM public.basubasa_create_requests WHERE expires_at<=statement_timestamp()
      ORDER BY expires_at,account_id,request_key LIMIT 100`);
    summary.createReceiptCandidates = receipts.rowCount;
    summary.createReceiptCandidateCountCapped = receipts.rowCount === 100;
    if (execute && receipts.rowCount > 0) {
      const purged = await db.query(`WITH target AS (
        SELECT account_id,request_key FROM public.basubasa_create_requests
        WHERE expires_at<=statement_timestamp()
        ORDER BY expires_at,account_id,request_key LIMIT 100 FOR UPDATE SKIP LOCKED
      ) DELETE FROM public.basubasa_create_requests r USING target
        WHERE r.account_id=target.account_id AND r.request_key=target.request_key
          AND r.expires_at<=clock_timestamp() RETURNING r.request_key`);
      summary.createReceiptsPurged = purged.rowCount;
    }

  } catch (error) {
    logFailureSafely('api.service', 'Retention sweep error:', error.code || error.message);
    summary.errors.push(safeErrorRecord('api.service', [error]).category);
  }

  return summary;
}

if (require.main === module) {
  runRetentionSweep(pool)
    .then(summary => {
      console.log('RETENTION SWEEP SUMMARY:', JSON.stringify(summary, null, 2));
      // Round 10 (D24): a sweep that recorded errors must not report success to the scheduler/alerting.
      if (summary.errors.length) process.exitCode = 1;
    })
    .catch(err => {
      console.error('RETENTION WORKER FATAL:', err);
      process.exitCode = 1;
    })
    .finally(async () => {
      await pool.end();
    });
}

module.exports = { runRetentionSweep };
