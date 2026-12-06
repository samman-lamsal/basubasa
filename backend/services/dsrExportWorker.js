'use strict';
// Round 7: trusted DSR export job runner. NOT an HTTP route and not a scheduler.
// Composition of the reviewed parts, each under its own dedicated database login:
//   1. collectScopedAccountSnapshot  - basubasa_dsr_export_reader, REPEATABLE READ READ ONLY
//   2. verifyExportCoverage          - every table/column of the live catalog classified by an
//                                       APPROVED inventory whose SHA-256 is pinned by deployment
//   3. stageApprovedDsrExport        - basubasa_dsr_export_writer, write-only definer gateway
// Completion (status 'completed') stays an authenticated admin action that re-opens the artifact;
// expiry purge stays the separate retention worker. Plaintext is held only in memory, never written
// to disk or logged, and is zeroed after sealing.
const {collectScopedAccountSnapshot} = require('./dsrAccountSnapshotV1');
const {stageApprovedDsrExport} = require('./dsrExportTrustedWriter');
const {verifyExportCoverage} = require('./dsrExportCoverage');
const {CATALOG_SQL} = require('./dsrSchemaCatalog');
const {validId, MAX_EXPORT_BYTES} = require('./dsrExportEnvelope');
const EXPORT_SCHEMA = 'basubasa-dsr-export-v1';

class DsrJobError extends Error {
  constructor(code) { super('DSR export job refused'); this.name = 'DsrJobError'; this.code = code; }
}

async function observeCatalog(readerPool) {
  // Catalog-only read on the reader login (no table data).
  const r = await readerPool.query(CATALOG_SQL);
  if (r.rowCount !== 1 || !Array.isArray(r.rows?.[0]?.catalog)) throw new DsrJobError('DSR_CATALOG_UNAVAILABLE');
  return r.rows[0].catalog;
}

/**
 * @returns {{staged:true, existing:boolean, requestId:string, accountId:string, plaintextSha256?:string}}
 */
async function runDsrExportJob({readerPool, writerPool, requestId, accountId, key, coverage} = {}) {
  if (!readerPool || !writerPool || readerPool === writerPool || !validId(requestId) || !validId(accountId))
    throw new DsrJobError('DSR_JOB_INVALID');
  if (!coverage || !Buffer.isBuffer(coverage.inventoryBytes) || typeof coverage.approvedInventorySha256 !== 'string' ||
      !coverage.sourcePins || typeof coverage.sourcePins !== 'object')
    throw new DsrJobError('DSR_APPROVED_INVENTORY_REQUIRED');
  const collected = await collectScopedAccountSnapshot({pool: readerPool, requestId, accountId});
  collected.plaintext.fill(0); // the collector's own scoped encoding is not exported
  let plaintext;
  try {
    const observedCatalog = await observeCatalog(readerPool);
    const verified = verifyExportCoverage({...coverage, observedCatalog, datasets: collected.snapshot.datasets});
    plaintext = Buffer.from(JSON.stringify({schema: EXPORT_SCHEMA, requestId, accountId,
      inventorySha256: verified.inventorySha256, catalogSha256: verified.catalogSha256,
      manifest: verified.manifest, datasets: collected.snapshot.datasets}), 'utf8');
    if (plaintext.length > MAX_EXPORT_BYTES) throw new DsrJobError('DSR_EXPORT_TOO_LARGE');
    const exact = Buffer.from(plaintext); // the verifier compares against an independent copy
    const verifyComplete = async ({requestId: r, accountId: a, plaintext: p}) => {
      if (r !== requestId || a !== accountId || !Buffer.isBuffer(p) || !p.equals(exact)) throw new DsrJobError('DSR_VERIFY_MISMATCH');
      return {ready: true, requestId, accountId, schema: EXPORT_SCHEMA};
    };
    try {
      await stageApprovedDsrExport({pool: writerPool, requestId, accountId, plaintext, verifyComplete, key});
      return {staged: true, existing: false, requestId, accountId};
    } catch (error) {
      // Lost COMMIT acknowledgement or a crashed earlier run: the artifact table is create-only
      // (primary key on request_id). A duplicate means an artifact for this request already
      // exists; it is never overwritten and the job is complete.
      if (error && error.code === '23505') return {staged: true, existing: true, requestId, accountId};
      throw error;
    } finally { exact.fill(0); }
  } finally {
    if (plaintext) plaintext.fill(0);
  }
}

module.exports = {runDsrExportJob, DsrJobError, EXPORT_SCHEMA};
