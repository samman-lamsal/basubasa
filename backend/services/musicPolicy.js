'use strict';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_SEARCH = 80;
function parseSearch(raw) {
  if (typeof raw !== 'string') return null;
  if (/[\u0000-\u001f\u007f]/u.test(raw)) return null;
  const q = raw.trim().replace(/\s+/g, ' ');
  if (q.length < 2 || q.length > MAX_SEARCH) return null;
  return q;
}
function parseLimit(raw, max = 30) {
  if (raw === undefined) return 15;
  if (typeof raw !== 'string' || !/^[1-9]\d*$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n <= max ? n : null;
}
function parsePage(raw) {
  if (raw === undefined) return 0;
  if (typeof raw !== 'string' || !/^(0|[1-9]\d*)$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n <= 100 ? n : null;
}
function escapeLike(q) {
  return q.replace(/[\\%_]/g, '\\$&');
}
function validTrackId(id) { return typeof id === 'string' && UUID.test(id); }
function canOfferTrack(t, now = new Date()) {
  return !!t && t.status === 'approved' && !!t.rights_verified_at &&
    !!t.rights_evidence_ref && !!t.audio_object_key && !!t.preview_object_key &&
    t.rights_revoked_at == null &&
    t.sync_allowed === true && t.ugc_allowed === true &&
    t.ads_allowed === true && t.mobile_allowed === true &&
    t.worldwide_allowed === true && t.preview_allowed === true &&
    (t.license_starts_at == null || new Date(t.license_starts_at) <= now) &&
    (t.license_expires_at == null || new Date(t.license_expires_at) > now);
}
module.exports = { parseSearch, parseLimit, parsePage, escapeLike, validTrackId, canOfferTrack };
