'use strict';
// Private DSR artifact cleanup. Intentionally NOT exposed through any HTTP route.
// The installed worker role and PG18 privileges remain independent release gates.
const WORKER_ROLE = 'basubasa_dsr_export_worker';
const MAX_BATCH = 100;
class DsrRetentionError extends Error {
  constructor(message) { super(message); this.name = 'DsrRetentionError'; }
}
function validateArgs(pool, opts) {
  if (!pool || typeof pool.connect !== 'function') throw new DsrRetentionError('Private database connection required');
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) throw new DsrRetentionError('Invalid options');
  if (!Number.isSafeInteger(opts.limit) || opts.limit < 1 || opts.limit > MAX_BATCH)
    throw new DsrRetentionError('Cleanup batch limit must be 1–100');
  if (typeof opts.execute !== 'boolean') throw new DsrRetentionError('Explicit execute mode required');
}
/**
 * Delete expired ciphertext only, in one bounded transaction. Never cleans up
 * the original data, copyright evidence, child-safety holds or audit records.
 * A dedicated NO-superuser LOGIN named
 * basubasa_dsr_export_worker must be provisioned and permission-reviewed
 * separately. SQL access is only through two restricted definer functions.
 * The companion migration is NOT executed by this source patch.
 *
 * @returns {{mode:'DRY_RUN'|'EXECUTE', eligibleAtMost:number, deleted:number}}
 */
async function sweepExpiredDsrExports(pool, {limit = 100, execute = false} = {}) {
  validateArgs(pool, {limit,execute});
  let client;
  let begun = false;
  let committed = false;
  let commitAttempted = false;
  let failure = null;
  try {
    client = await pool.connect();
    await client.query('BEGIN'); begun = true;
    await client.query("SET LOCAL lock_timeout = '3s'");
    await client.query("SET LOCAL statement_timeout = '20s'");
    // session_user prevents an ordinary web session with SET ROLE from
    // impersonating the worker even if role membership has been misgranted.
    const who = await client.query('SELECT current_user AS current_role, session_user AS login_role');
    if (who.rowCount !== 1 || who.rows?.[0]?.current_role !== WORKER_ROLE ||
        who.rows?.[0]?.login_role !== WORKER_ROLE)
      throw new DsrRetentionError('Dedicated export worker authority required');
    let eligibleAtMost = 0, deleted = 0;
    if (!execute) {
      // SECURITY DEFINER function validates the direct worker login and
      // performs its own limited table access; this connection gets no UPDATE.
      const c = await client.query(
        'SELECT public.basubasa_dsr_export_cleanup_count($1::integer) AS n', [limit]);
      if (c.rowCount !== 1 || !Number.isInteger(c.rows?.[0]?.n) ||
          c.rows[0].n < 0 || c.rows[0].n > limit)
        throw new DsrRetentionError('Unexpected bounded count');
      eligibleAtMost = c.rows[0].n;
    } else {
      const r = await client.query(
        'SELECT public.basubasa_dsr_export_cleanup_delete($1::integer) AS n', [limit]);
      if (r.rowCount !== 1 || !Number.isInteger(r.rows?.[0]?.n) ||
          r.rows[0].n < 0 || r.rows[0].n > limit)
        throw new DsrRetentionError('Unexpected bounded deletion count');
      deleted = r.rows[0].n;
      eligibleAtMost = deleted;
    }
    commitAttempted = true;
    await client.query('COMMIT'); committed = true;
    return {mode:execute ? 'EXECUTE' : 'DRY_RUN', eligibleAtMost, deleted};
  } catch (err) {
    failure = err;
    throw err;
  } finally {
    if (client) {
      if (begun && !committed && !commitAttempted) {
        try { await client.query('ROLLBACK'); }
        catch (rollbackError) { if (!failure) failure = rollbackError; }
      }
      // A failed COMMIT might have succeeded. Never retry or reuse the client.
      try { client.release(failure || undefined); } catch (_) { /* preserve cause */ }
    }
  }
}
module.exports = {sweepExpiredDsrExports, DsrRetentionError, MAX_BATCH};
