'use strict';
// Single read/write transaction admission gate for authenticated copyright
// notices. REVIEW ONLY: metadata-only intake remains unmounted.
// All writers MUST use the same advisory lock before checking either table.
const MAX_DAILY_NOTICES = 5;
const ADVISORY_NAMESPACE = 97414;
const TARGETS = new Set(['post', 'reel']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const METADATA_TABLE = 'public.basubasa_rights_metadata_notices_v1';

function refusal(http, error, metadataTableAvailable) {
  return {allowed:false, http, error, metadataTableAvailable};
}

async function checkCopyrightNoticeAdmission(client, accountId, targetType, targetId, options={}) {
  if (!client || typeof client.query !== 'function' || !UUID.test(accountId || '') ||
      !UUID.test(targetId || '') || !TARGETS.has(targetType) ||
      (options.requireMetadataTable !== undefined && typeof options.requireMetadataTable !== 'boolean')) {
    throw new TypeError('Authenticated copyright account, target, and database client are required');
  }
  // A caller must already be in a transaction. This serializes simultaneous
  // standard/metadata submissions by the same claimant across both paths.
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text,97414))',[accountId]);
  const presence = await client.query(
    "SELECT to_regclass('public.basubasa_rights_metadata_notices_v1') IS NOT NULL AS installed");
  if (presence.rowCount !== 1 || typeof presence.rows[0].installed !== 'boolean') {
    throw new Error('Cannot verify metadata rights-intake schema');
  }
  const installed = presence.rows[0].installed;
  if (!installed && options.requireMetadataTable === true) {
    return refusal(503, 'Metadata-only copyright intake is unavailable', false);
  }
  // The legacy copyright endpoint remains usable before the draft table is
  // installed. Never silently suppress a query/permission error once present.
  const metadataDaily = installed ? ` +
    (SELECT COUNT(*) FROM ${METADATA_TABLE} m
      WHERE m.claimant_account_id=$1 AND m.created_at>statement_timestamp()-interval '24 hours')` : '';
  const metadataDuplicate = installed ? ` OR EXISTS (
    SELECT 1 FROM ${METADATA_TABLE} m
    WHERE m.claimant_account_id=$1 AND m.target_type=$2 AND m.target_id=$3
      AND m.created_at>statement_timestamp()-interval '24 hours')` : '';
  const counts = await client.query(`SELECT (
    (SELECT COUNT(*) FROM public.basubasa_copyright_cases c
      WHERE c.claimant_account_id=$1 AND c.created_at>statement_timestamp()-interval '24 hours')
    ${metadataDaily}
   ) AS daily_count, (
    EXISTS (SELECT 1 FROM public.basubasa_copyright_cases c
      WHERE c.claimant_account_id=$1 AND c.target_type=$2 AND c.target_id=$3
      AND (c.status IN ('pending','reviewing','removed')
           OR c.created_at>statement_timestamp()-interval '24 hours'))
    ${metadataDuplicate}
   ) AS duplicate`, [accountId, targetType, targetId]);
  if (counts.rowCount !== 1 || !counts.rows[0] ||
      !Number.isSafeInteger(Number(counts.rows[0].daily_count)) ||
      typeof counts.rows[0].duplicate !== 'boolean') {
    throw new Error('Cannot verify copyright notice admission counters');
  }
  if (Number(counts.rows[0].daily_count) >= MAX_DAILY_NOTICES)
    return refusal(429, 'Copyright notice limit reached', installed);
  if (counts.rows[0].duplicate)
    return refusal(409, 'A case or recent notice already exists', installed);
  return {allowed:true, metadataTableAvailable:installed};
}
module.exports = Object.freeze({checkCopyrightNoticeAdmission, MAX_DAILY_NOTICES, ADVISORY_NAMESPACE});
