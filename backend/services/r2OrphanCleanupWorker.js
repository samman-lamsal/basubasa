'use strict';
// Round 8: R2 orphan reconciliation and cleanup worker. NOT an HTTP route, scheduler or bootstrap.
// Requires review_proposals/20261109_r2_orphan_reconciliation_REVIEW_ONLY.sql and a dedicated login
// that may only SET ROLE basubasa_r2_orphan_worker. The storage adapter (head, conditional get, delete)
// is supplied by the separately provisioned cleanup deployment; the web runtime and r2Storage's fenced
// deleteObject are never used. Deletion happens only after:
//   1. a database claim (seal + lease) of an attempt that is old, never attached, has no ledger
//      history and no legal hold;
//   2. a database revalidation under lock immediately before storage I/O;
//   3. HEAD size check, conditional GET and exact SHA-256 match with the journal's expected digest.
// Any database error or ambiguity stops before deletion. Outcomes are durable and idempotent.
const crypto = require('node:crypto');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const WORKER_ROLE = 'basubasa_r2_orphan_worker';
const MAX_BYTES = {images: 20_000_000, reels: 50_000_000};

class OrphanCleanupError extends Error {
  constructor(code) { super('R2 orphan cleanup refused'); this.name = 'OrphanCleanupError'; this.code = code; }
}
function missing(e) {
  return e?.name === 'NotFound' || e?.name === 'NoSuchKey' || e?.$metadata?.httpStatusCode === 404;
}
async function withWorker(pool, work) {
  const client = await pool.connect();
  let failure;
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE ' + WORKER_ROLE);
    const who = await client.query('SELECT current_user AS role');
    if (who.rows?.[0]?.role !== WORKER_ROLE) throw new OrphanCleanupError('R2_ORPHAN_WORKER_ROLE_REQUIRED');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    failure = e;
    try { await client.query('ROLLBACK'); } catch (_) { /* connection is discarded below */ }
    throw e;
  } finally { client.release(failure); }
}
async function digestOf(body, limit) {
  const hash = crypto.createHash('sha256'); let bytes = 0;
  for await (const chunk of body) {
    if (!(chunk instanceof Uint8Array)) throw new OrphanCleanupError('R2_ORPHAN_NONBINARY_BODY');
    bytes += chunk.byteLength;
    if (bytes > limit) throw new OrphanCleanupError('R2_ORPHAN_BODY_TOO_LARGE');
    hash.update(chunk);
  }
  return {bytes, sha256: hash.digest('hex')};
}

/** One attempt: revalidate, verify exact bytes, delete, confirm, record. Never throws for storage
 *  outcomes; database failures propagate (and nothing is deleted after a failed revalidation). */
async function cleanOne({pool, storage, attemptId, leaseToken, minAgeSeconds}) {
  const plan = await withWorker(pool, c => c.query(
    'SELECT public.basubasa_r2_orphan_revalidate_v1($1::uuid,$2::uuid,$3::integer) AS r',
    [attemptId, leaseToken, minAgeSeconds]).then(r => r.rows[0]?.r));
  if (plan?.outcome !== 'ok') return {attemptId, outcome: plan?.outcome || 'not_eligible'};
  const {bucket, key, sha256} = plan; const bytes = Number(plan.bytes);
  if (!MAX_BYTES[bucket] || !Number.isSafeInteger(bytes) || bytes < 1 || bytes > MAX_BYTES[bucket] || !/^[a-f0-9]{64}$/.test(sha256))
    throw new OrphanCleanupError('R2_ORPHAN_IDENTITY_INVALID');
  const record = (outcome, etag = null) => withWorker(pool, c => c.query(
    'SELECT public.basubasa_r2_orphan_record_v1($1::uuid,$2::uuid,$3::text,$4::text) AS ok',
    [attemptId, leaseToken, outcome, etag])).then(() => ({attemptId, outcome}));
  let head;
  try { head = await storage.headObject({kind: bucket, key}); }
  catch (e) { return missing(e) ? record('absent') : record('retry'); }
  if (Number(head?.ContentLength) !== bytes || typeof head?.ETag !== 'string') return record('blocked_object_changed', head?.ETag || null);
  let observed;
  try {
    const got = await storage.getObject({kind: bucket, key, ifMatch: head.ETag});
    if (Number(got?.ContentLength) !== bytes || got?.ETag !== head.ETag || !got?.Body) return record('blocked_object_changed', head.ETag);
    observed = await digestOf(got.Body, MAX_BYTES[bucket]);
  } catch (e) {
    if (missing(e)) return record('absent');
    if (e?.code === 'R2_ORPHAN_NONBINARY_BODY' || e?.code === 'R2_ORPHAN_BODY_TOO_LARGE') return record('blocked_object_changed', head.ETag);
    return record('retry');
  }
  if (observed.bytes !== bytes || observed.sha256 !== sha256) return record('blocked_digest_mismatch', head.ETag);
  try { await storage.deleteObject({kind: bucket, key, ifMatch: head.ETag}); }
  catch (e) { return missing(e) ? record('absent') : record('retry'); }
  try { await storage.headObject({kind: bucket, key}); return record('retry'); } // still present: retry later
  catch (e) { return missing(e) ? record('deleted', head.ETag) : record('retry'); }
}

async function runOrphanCleanup({pool, storage, limit = 25, minAgeSeconds = 86400, leaseSeconds = 300} = {}) {
  if (!pool || typeof pool.connect !== 'function' || !storage ||
      ['headObject', 'getObject', 'deleteObject'].some(k => typeof storage[k] !== 'function'))
    throw new OrphanCleanupError('R2_ORPHAN_DEPENDENCIES_REQUIRED');
  const claimed = await withWorker(pool, c => c.query(
    'SELECT attempt_id, lease_token FROM public.basubasa_r2_orphan_claim_v1($1::integer,$2::integer,$3::integer)',
    [limit, minAgeSeconds, leaseSeconds]).then(r => r.rows));
  const results = [];
  for (const row of claimed) {
    if (!UUID.test(row.attempt_id || '') || !UUID.test(row.lease_token || '')) throw new OrphanCleanupError('R2_ORPHAN_CLAIM_INVALID');
    try {
      results.push(await cleanOne({pool, storage, attemptId: row.attempt_id, leaseToken: row.lease_token, minAgeSeconds}));
    } catch (e) {
      // Database failure or invalid identity: never delete; the lease expires and a later run re-verifies.
      results.push({attemptId: row.attempt_id, outcome: 'error', code: e?.code || 'ERROR'});
    }
  }
  return {claimed: claimed.length, results};
}
module.exports = {runOrphanCleanup, OrphanCleanupError, WORKER_ROLE};
