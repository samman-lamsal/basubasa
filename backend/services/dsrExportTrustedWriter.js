'use strict';
// Trusted DSR artifact staging boundary. This file is NOT a data collector,
// scheduler or HTTP route. It remains fail-closed until a complete account
// snapshot verifier is implemented and deliberately wired by a trusted worker.
const {sealExport, validId, MAX_EXPORT_BYTES} = require('./dsrExportEnvelope');
const WORKER_LOGIN = 'basubasa_dsr_export_writer';

class DsrWriterError extends Error {
  constructor(message) { super(message); this.name = 'DsrWriterError'; }
}

function requireArgs({pool, requestId, accountId, plaintext, verifyComplete}) {
  if (!pool || typeof pool.connect !== 'function') throw new DsrWriterError('Private database connection required');
  if (!validId(requestId) || !validId(accountId)) throw new DsrWriterError('Invalid DSR identity');
  if (!Buffer.isBuffer(plaintext) || plaintext.length < 1 || plaintext.length > MAX_EXPORT_BYTES)
    throw new DsrWriterError('Invalid export size');
  if (typeof verifyComplete !== 'function')
    throw new DsrWriterError('Trusted full-snapshot verification unavailable');
}

async function stageApprovedDsrExport({pool, requestId, accountId, plaintext,
  verifyComplete, key} = {}) {
  requireArgs({pool, requestId, accountId, plaintext, verifyComplete});
  // The caller-supplied verifier must be a deliberately wired, trusted data
  // collector. The repository has no such collector yet; callers must not use
  // a constant-true shim or expose this service to untrusted API inputs.
  let approval;
  try {
    approval = await verifyComplete({requestId, accountId, plaintext});
  } catch (_e) {
    throw new DsrWriterError('Trusted full-snapshot verification failed');
  }
  if (!approval || approval.ready !== true || approval.requestId !== requestId ||
      approval.accountId !== accountId || approval.schema !== 'basubasa-dsr-export-v1')
    throw new DsrWriterError('Trusted full-snapshot verification failed');

  const sealed = sealExport({requestId, accountId, plaintext, key});
  let client, begun = false, commitAttempted = false, committed = false, failure = null;
  try {
    client = await pool.connect();
    await client.query('BEGIN'); begun = true;
    await client.query("SET LOCAL lock_timeout = '3s'");
    await client.query("SET LOCAL statement_timeout = '20s'");
    const ident = await client.query('SELECT current_user AS current_role, session_user AS login_role');
    if (ident.rowCount !== 1 || ident.rows?.[0]?.current_role !== WORKER_LOGIN ||
        ident.rows?.[0]?.login_role !== WORKER_LOGIN)
      throw new DsrWriterError('Dedicated export writer authority required');
    const result = await client.query(
      `SELECT public.basubasa_dsr_export_stage_artifact($1::uuid,$2::uuid,
        $3::bytea,$4::bytea,$5::bytea,$6::integer,$7::char(64)) AS written`,
      [requestId,accountId,sealed.encryptedPayload,sealed.nonce,sealed.authTag,
        sealed.plaintextBytes,sealed.plaintextSha256]);
    if (result.rowCount !== 1 || result.rows?.[0]?.written !== requestId)
      throw new DsrWriterError('Artifact staging result invalid');
    commitAttempted = true;
    await client.query('COMMIT'); committed = true;
    return {staged:true, requestId, accountId};
  } catch (err) { failure = err; throw err; }
  finally {
    if (client) {
      if (begun && !committed && !commitAttempted) {
        try { await client.query('ROLLBACK'); }
        catch (rollbackError) { if (!failure) failure = rollbackError; }
      }
      try { client.release(failure || undefined); } catch (_) { /* preserve original error */ }
    }
    // Ciphertext and secrets are not emitted or logged by this component.
  }
}
module.exports = {stageApprovedDsrExport, DsrWriterError, WORKER_LOGIN};
