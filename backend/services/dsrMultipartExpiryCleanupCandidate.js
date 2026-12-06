'use strict';
// INACTIVE/REVIEW ONLY. No runtime entrypoint, network or direct table access.
const WORKER_LOGIN = 'basubasa_dsr_multipart_candidate_cleanup';
const MAX_BATCH = 100;
class DsrMultipartCleanupCandidateError extends Error {
  constructor(message) { super(message); this.name = 'DsrMultipartCleanupCandidateError'; }
}
async function sweepExpiredMultipartCandidate(pool, opts = {}) {
  if (!opts || typeof opts !== 'object' || Array.isArray(opts))
    throw new DsrMultipartCleanupCandidateError('Invalid private multipart cleanup parameters');
  const {limit = 100, execute = false} = opts;
  if (!pool || typeof pool.connect !== 'function' || !Number.isSafeInteger(limit) ||
      limit < 1 || limit > MAX_BATCH || typeof execute !== 'boolean')
    throw new DsrMultipartCleanupCandidateError('Invalid private multipart cleanup parameters');
  let client, begun = false, commitAttempted = false, committed = false, failure = null;
  try {
    client = await pool.connect();
    await client.query('BEGIN'); begun = true;
    await client.query("SET LOCAL lock_timeout = '3s'");
    await client.query("SET LOCAL statement_timeout = '20s'");
    const who = await client.query('SELECT current_user AS current_role, session_user AS login_role');
    if (who.rowCount !== 1 || who.rows?.[0]?.current_role !== WORKER_LOGIN ||
        who.rows?.[0]?.login_role !== WORKER_LOGIN)
      throw new DsrMultipartCleanupCandidateError('Dedicated private cleanup login required');
    const functionName = execute ? 'basubasa_dsr_multipart_candidate_cleanup_delete'
      : 'basubasa_dsr_multipart_candidate_cleanup_count';
    const result = await client.query(`SELECT public.${functionName}($1::integer) AS n`, [limit]);
    const n = result?.rows?.[0]?.n;
    if (result?.rowCount !== 1 || !Number.isInteger(n) || n < 0 || n > limit)
      throw new DsrMultipartCleanupCandidateError('Invalid cleanup gateway response');
    commitAttempted = true;
    await client.query('COMMIT'); committed = true;
    return {mode: execute ? 'EXECUTE' : 'DRY_RUN', eligibleAtMost: n, deleted: execute ? n : 0};
  } catch (error) { failure = error; throw error; }
  finally {
    if (client) {
      if (begun && !commitAttempted && !committed) {
        try { await client.query('ROLLBACK'); }
        catch (error) { if (!failure) failure = error; }
      }
      // A failed COMMIT could already have committed: never retry or reuse connection.
      try { client.release(failure || undefined); } catch (_) { /* original exception retained */ }
    }
  }
}
module.exports = {sweepExpiredMultipartCandidate, DsrMultipartCleanupCandidateError,
  WORKER_LOGIN, MAX_BATCH};
