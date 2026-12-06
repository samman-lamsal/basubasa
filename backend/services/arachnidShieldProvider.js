'use strict';
// M-4 (media phase): Project Arachnid Shield (Canadian Centre for Child Protection) specialised CSAM hash matching,
// registered in services/csamHashProvider.js as provider 'arachnid' (BASUBASA_CSAM_HASH_PROVIDER=arachnid).
// API (official SDKs): POST https://shield.projectarachnid.com/v1/media/ with the raw media bytes, HTTP Basic auth,
// Content-Type = media type. Response JSON: classification in {'csam','harmful-to-children','no-known-match'},
// match_type in {null,'exact','near'}, sha256_hex, sha1_base32, size_bytes, near_match_details.
//
// Data minimisation (Shield ToU s.5 / s.13(e), Data Protection Addendum s.4): only the outcome ('match'/'no_match')
// leaves this module. classification details, near-match details and Shield's hashes are never stored or logged.
// Fail closed: any HTTP error, malformed body, unknown classification or a sha256 that differs from the bytes we
// scanned throws -> csamHashProvider records outcome 'error' -> the media stays private.
// Credentials: BASUBASA_ARACHNID_USERNAME / BASUBASA_ARACHNID_PASSWORD, only in the scanner's EnvironmentFile.
const OFFICIAL = 'https://shield.projectarachnid.com/v1/';
const MATCH = new Set(['csam', 'harmful-to-children']);
const MEDIA_TYPES = { image: 'image/webp' };

function fail(code, message) { return Object.assign(new Error(message), { code }); }

function baseUrl(env) {
  const lab = env.BASUBASA_ARACHNID_LAB_URL;
  if (lab === undefined) return OFFICIAL;
  // Lab-only mock (synthetic tests). Never honoured outside development, and only on loopback.
  if (env.NODE_ENV !== 'development' || !/^http:\/\/127\.0\.0\.1:\d{2,5}\/v1\/$/.test(lab)) {
    throw fail('ARACHNID_LAB_URL_REFUSED', 'Arachnid lab URL refused');
  }
  return lab;
}

function credentials(env) {
  const u = env.BASUBASA_ARACHNID_USERNAME, p = env.BASUBASA_ARACHNID_PASSWORD;
  if (typeof u !== 'string' || typeof p !== 'string' || !u.trim() || !p || /[\r\n:]/.test(u) || /[\r\n]/.test(p)) {
    throw fail('ARACHNID_CREDENTIALS_UNAVAILABLE', 'Arachnid credentials unavailable');
  }
  return 'Basic ' + Buffer.from(`${u.trim()}:${p}`).toString('base64');
}

function create({ env = process.env, fetchImpl = fetch, timeoutMs = 7500 } = {}) {
  return {
    async check({ bytes, mediaType, contentSha256 }) {
      const type = MEDIA_TYPES[mediaType];
      if (!type || !Buffer.isBuffer(bytes) || bytes.length < 1) throw fail('ARACHNID_UNSUPPORTED_MEDIA', 'Unsupported media');
      const auth = credentials(env); const url = baseUrl(env) + 'media/';
      const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), timeoutMs);
      let res, data;
      try {
        res = await fetchImpl(url, { method: 'POST', body: bytes, signal: ctl.signal, redirect: 'error',
          headers: { Authorization: auth, 'Content-Type': type, Accept: 'application/json' } });
        data = await res.json();
      } catch (_) {
        throw fail('ARACHNID_REQUEST_FAILED', 'Arachnid request failed');
      } finally { clearTimeout(timer); }
      if (!res.ok || !data || typeof data !== 'object') throw fail(`ARACHNID_HTTP_${Number(res.status) || 0}`, 'Arachnid error');
      // Bind the verdict to the exact bytes we scanned (the same bytes the AI scan certified).
      if (typeof data.sha256_hex !== 'string' || data.sha256_hex.toLowerCase() !== contentSha256) {
        throw fail('ARACHNID_DIGEST_MISMATCH', 'Arachnid digest mismatch');
      }
      if (MATCH.has(data.classification)) return { outcome: 'match' };
      if (data.classification === 'no-known-match' && data.match_type == null) return { outcome: 'no_match' };
      throw fail('ARACHNID_UNKNOWN_CLASSIFICATION', 'Arachnid unknown classification');
    }
  };
}

// The registered implementation reads the environment at call time (rotate credentials by restarting the unit).
module.exports = { create, check: args => create().check(args), OFFICIAL };
