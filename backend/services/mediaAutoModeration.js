'use strict';
// REVIEW ONLY (AI-first moderation, 20261115). Called by the scanner workers right after a scan is persisted.
// 1) runs the specialised CSAM hash check (if a provider is configured) and records it through the SQL definer;
// 2) asks the SQL policy (public.basubasa_media_auto_decide_v1) to decide. All decision logic and all checks are
//    re-verified in PostgreSQL under row locks; this module only transports results. Any failure here leaves the
//    media private (fail closed) and never throws into the scanner. The scanner's DB login must be granted
//    basubasa_automod_invoker; the API login (socialapp) is never granted it.
const { logError } = require('./safeErrorLog');
const csam = require('./csamHashProvider');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DECISIONS = new Set(['auto_publish', 'human_review', 'quarantine', 'child_safety_escalation']);

async function afterScan({ db, mediaId, contentSha256, mediaType, bytes, filePath }, { hashCheck = csam.check } = {}) {
  if (!db || typeof db.query !== 'function' || !UUID.test(mediaId || '')) return { outcome: 'failed_closed', reason: 'invalid_input' };
  // 1. Specialised child-safety hash check. Unavailable provider -> no record -> policy says csam_hash_check_missing.
  try {
    const r = await hashCheck({ bytes, filePath, mediaType, contentSha256 });
    await db.query('SELECT public.basubasa_media_hash_check_record_v1($1::uuid,$2::text,$3::text,$4::text)',
      [mediaId, contentSha256, r.provider, r.outcome]);
  } catch (e) {
    if (e?.code !== 'CSAM_PROVIDER_UNAVAILABLE') logError('automod.hash', 'CSAM hash check failed:', e?.code || 'error');
  }
  // 2. Policy decision (authoritative, in SQL).
  try {
    const q = await db.query('SELECT public.basubasa_media_auto_decide_v1($1::uuid) AS r', [mediaId]);
    const r = q?.rows?.[0]?.r;
    if (!r || typeof r.outcome !== 'string') return { outcome: 'failed_closed', reason: 'malformed_result' };
    if (r.outcome === 'decided' && !DECISIONS.has(r.decision)) return { outcome: 'failed_closed', reason: 'unknown_decision' };
    return r;
  } catch (e) {
    logError('automod.decide', 'Automated decision failed (media stays private):', e?.code || 'error');
    return { outcome: 'failed_closed', reason: 'decision_error' };
  }
}

module.exports = { afterScan };
