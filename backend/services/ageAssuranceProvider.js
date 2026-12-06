'use strict';
// REVIEW ONLY (Legal decision B6, 2026-11-07). Provider abstraction for EXTERNAL privacy-preserving age assurance.
// UNWIRED: no route imports this. NO vendor is chosen or registered. D33 (self-declared DOB, 18+ worldwide) is the
// normal signup path with NO third-party check. This layer is used ONLY for escalated age challenges
// (backend/services/ageChallenge.js: credible underage reports, regulatory requirements, justified risk signals).
//
// Data minimisation is enforced here, not trusted to the vendor adapter:
//  * Basubasa keeps ONLY: provider id, outcome (verified_18_plus | not_verified | error), verifiedAt, method, level,
//    and an opaque provider reference token. Nothing else.
//  * An adapter result containing identity-document, facial-image, name, address, date-of-birth or other identity
//    attributes is REFUSED (treated as an error), so such data cannot reach storage by accident.
//  * Anything ambiguous, malformed, late or unknown is 'error' / 'not_verified' (fail closed: never 'verified').
// Never used for advertising personalisation; never shown publicly. Supersedes the unwired, vendor-preapproving
// trustedAgeVerifierInterface.js for any new integration (that file requires a full verified DOB and is left untouched).

// confirmed_under_18: the provider positively confirmed the person is under 18 (accepted only from document or
// digital-ID methods; an estimate below the threshold is NOT a confirmation and must come back as not_verified).
const OUTCOMES = Object.freeze(['verified_18_plus', 'confirmed_under_18', 'not_verified', 'error']);
const CONFIRMING_METHODS = Object.freeze(['id_document', 'digital_id', 'reusable_credential']);
// Method vocabulary (what the provider did), kept coarse on purpose.
const METHODS = Object.freeze(['facial_age_estimation', 'digital_id', 'id_document', 'reusable_credential', 'other']);
const LEVELS = Object.freeze(['standard', 'high']); // e.g. 'high' where a regulator requires "highly effective" assurance
const ALLOWED_KEYS = new Set(['outcome', 'verifiedAt', 'method', 'level', 'reference']);
// Attribute names that indicate over-collection. Matching is case-insensitive on keys at any depth.
const FORBIDDEN_KEY = /(document|passport|licen[cs]e|national_?id|id_?number|selfie|face|image|photo|portrait|biometric|template|name|address|dob|birth|age_?years|estimated_?age|nationality|gender|sex)/i;
const REFERENCE = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;

const registry = new Map();

function register(name, adapter) {
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9_-]{1,39}$/.test(name) || /^(lab|test|mock)/.test(name))
    throw new Error('Invalid age-assurance provider name');
  if (!adapter || typeof adapter.startSession !== 'function' || typeof adapter.readResult !== 'function')
    throw new Error('Adapter must implement startSession() and readResult()');
  registry.set(name, adapter);
}

function configuredProvider(env = process.env, reg = registry) {
  const name = env.BASUBASA_AGE_ASSURANCE_PROVIDER;
  if (!name || env.BASUBASA_AGE_ASSURANCE_ENABLED !== '1' || !reg.has(name)) return null;
  return { name, adapter: reg.get(name) };
}

function containsForbidden(value, depth = 0) {
  if (depth > 4 || value === null || typeof value !== 'object') return false;
  return Object.keys(value).some(k => FORBIDDEN_KEY.test(k) || containsForbidden(value[k], depth + 1));
}

/** Reduce an adapter result to the minimal record, or return an error record. Never throws. */
function normalizeResult(provider, raw, now = new Date()) {
  const fail = reason => ({ provider, outcome: 'error', verifiedAt: null, method: null, level: null, reference: null, reason });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return fail('malformed');
  if (containsForbidden(raw)) return fail('over_collection_refused');
  if (Object.keys(raw).some(k => !ALLOWED_KEYS.has(k))) return fail('unexpected_attribute');
  if (!OUTCOMES.includes(raw.outcome)) return fail('unknown_outcome');
  const reference = raw.reference === undefined || raw.reference === null ? null
    : (typeof raw.reference === 'string' && REFERENCE.test(raw.reference) ? raw.reference : undefined);
  if (reference === undefined) return fail('bad_reference');
  if (raw.outcome === 'confirmed_under_18') {
    // A positive under-18 finding closes an account, so it must come from a confirming method with a valid time.
    const tu = Date.parse(raw.verifiedAt);
    if (!CONFIRMING_METHODS.includes(raw.method) || !Number.isFinite(tu) || tu > now.getTime() + MAX_CLOCK_SKEW_MS)
      return fail('unconfirmed_under_18');
    return { provider, outcome: 'confirmed_under_18', verifiedAt: new Date(tu).toISOString(), method: raw.method, level: LEVELS.includes(raw.level) ? raw.level : null, reference, reason: null };
  }
  if (raw.outcome !== 'verified_18_plus') return { provider, outcome: raw.outcome, verifiedAt: null, method: null, level: null, reference, reason: null };
  const t = Date.parse(raw.verifiedAt);
  if (!Number.isFinite(t) || t > now.getTime() + MAX_CLOCK_SKEW_MS) return fail('bad_timestamp');
  if (!METHODS.includes(raw.method)) return fail('unknown_method');
  if (!LEVELS.includes(raw.level)) return fail('unknown_level');
  return { provider, outcome: 'verified_18_plus', verifiedAt: new Date(t).toISOString(), method: raw.method, level: raw.level, reference, reason: null };
}

/** Does a stored result satisfy a required level? Unknown/absent results never satisfy anything. */
function satisfies(result, requiredLevel) {
  if (!result || result.outcome !== 'verified_18_plus' || !LEVELS.includes(requiredLevel)) return false;
  return requiredLevel === 'standard' || result.level === 'high';
}

/** Market policy: which assurance (if any) a country requires beyond D33. EMPTY until counsel decides (B6).
 *  Values: 'self_declared' (D33 baseline) | 'standard' | 'high'. Unknown countries fall back to the baseline. */
const MARKET_REQUIREMENTS = Object.freeze({});
function requiredAssurance(countryCode, table = MARKET_REQUIREMENTS) {
  const c = typeof countryCode === 'string' ? countryCode.toUpperCase() : '';
  return table[c] ?? 'self_declared';
}

/** Ask the configured provider for a session; never passes account identifiers beyond an opaque per-session nonce. */
async function startSession(sessionNonce, opts = {}) {
  const p = configuredProvider(opts.env, opts.registry);
  if (!p) { const e = new Error('Age assurance provider unavailable'); e.code = 'AGE_ASSURANCE_UNAVAILABLE'; throw e; }
  if (typeof sessionNonce !== 'string' || !REFERENCE.test(sessionNonce)) throw new Error('Invalid session nonce');
  return { provider: p.name, ...(await p.adapter.startSession({ nonce: sessionNonce })) };
}

async function readResult(sessionNonce, opts = {}) {
  const p = configuredProvider(opts.env, opts.registry);
  if (!p) return { provider: null, outcome: 'error', verifiedAt: null, method: null, level: null, reference: null, reason: 'unavailable' };
  try { return normalizeResult(p.name, await p.adapter.readResult({ nonce: sessionNonce }), opts.now); }
  catch { return { provider: p.name, outcome: 'error', verifiedAt: null, method: null, level: null, reference: null, reason: 'adapter_error' }; }
}

module.exports = Object.freeze({ OUTCOMES, METHODS, LEVELS, register, configuredProvider, normalizeResult, satisfies,
  requiredAssurance, MARKET_REQUIREMENTS, startSession, readResult });
