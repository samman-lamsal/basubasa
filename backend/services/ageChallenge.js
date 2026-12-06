'use strict';
// REVIEW ONLY (Legal decision B6, updated 2026-11-07). Age-challenge state machine. UNWIRED: no route imports this.
//
// Model: ordinary signup = D33 (self-declared DOB, server/database verify 18+). There is NO third-party check at
// signup. Stronger age assurance is an ESCALATION, opened only for accounts with a credible age concern
// (an 'underage_account' report a moderator found credible, a regulatory requirement, or a justified risk signal).
// This is a separate state from ordinary content moderation: an age challenge is not a strike or a sanction.
//
// States:
//   open            moderator opened a challenge; user is asked to verify through the external provider
//   passed          provider returned verified_18_plus at the required level -> any age restriction lifted
//   under_18        provider (or a confirmed declaration) shows the person is under 18 -> account closed via the
//                   standard deletion pipeline (D33 path), legal/safety holds preserved
//   inconclusive    provider error / not_verified -> user may retry with another method, or request manual review
//   dismissed       moderator decided the concern was not credible (no action against the account)
//   expired         user did not respond in time; stays restricted if a restriction was required
// Restriction: only when required (regulatory requirement or high-risk signal). Ordinary credible reports open a
// challenge without restricting the account unless a moderator records why a restriction is needed.

const ageAssurance = require('./ageAssuranceProvider');

const BASES = Object.freeze(['underage_report', 'regulatory_requirement', 'risk_signal']);
const STATES = Object.freeze(['open', 'passed', 'under_18', 'inconclusive', 'dismissed', 'expired', 'appeal_open']);
const TERMINAL = new Set(['passed', 'under_18', 'dismissed']);
const MAX_ATTEMPTS = 3;
// Appeal window for an erroneous under-18 determination = the existing account-deletion grace period (30 days).
// Irreversible erasure must not happen before the window ends or while an appeal is open.
const APPEAL_WINDOW_DAYS = 30;
// Facial age estimation can NEVER confirm under 18 (error margins). A jurisdiction may narrow, never widen, this list.
const NEVER_CONFIRMING = new Set(['facial_age_estimation', 'other']);

function fail(code, message) { return Object.assign(new Error(message), { code }); }

/** Effects the caller applies in the same transaction:
 *   close_under_18: immediately block use (status pending_deletion), revoke sessions, keep legal/safety holds, enter
 *                   the controlled closure (D33 path). NO immediate erasure: erasure waits for the appeal window.
 *   hold_erasure_during_appeal: keep the account closed and restricted; erasure suspended until the appeal resolves.
 *   restore_eligibility_after_appeal: verified 18+ on appeal -> cancel the pending closure where legally and
 *                   operationally permitted (an operator confirms no other hold or sanction applies). */
function closedAt(now) { return (now instanceof Date ? now : new Date()).toISOString(); }
function confirmingMethods(approved) {
  const base = approved ?? ['id_document', 'digital_id', 'reusable_credential'];
  return new Set(base.filter(m => !NEVER_CONFIRMING.has(m)));
}

/** Open a challenge. restrict must be justified (regulatory basis or explicit moderator reason). */
function open({ basis, restrict = false, restrictReason = null, requiredLevel = 'standard' }) {
  if (!BASES.includes(basis)) throw fail('AGE_CHALLENGE_BASIS', 'Invalid challenge basis');
  if (!ageAssurance.LEVELS.includes(requiredLevel)) throw fail('AGE_CHALLENGE_LEVEL', 'Invalid required level');
  const mustRestrict = basis === 'regulatory_requirement';
  if (restrict && !mustRestrict && (typeof restrictReason !== 'string' || restrictReason.trim().length < 10))
    throw fail('AGE_CHALLENGE_RESTRICT_REASON', 'A restriction outside regulatory requirements needs a recorded reason');
  return { state: 'open', basis, requiredLevel, restricted: restrict || mustRestrict,
    restrictReason: restrict || mustRestrict ? (restrictReason || 'regulatory requirement') : null, attempts: 0, result: null };
}

/** Apply a normalised provider result (from ageAssuranceProvider.normalizeResult). Returns the next challenge state
 *  plus the account effect the caller must apply in the same transaction. */
function applyResult(challenge, result, { now = new Date(), approvedConfirmingMethods } = {}) {
  if (!challenge || !['open', 'inconclusive', 'expired', 'appeal_open'].includes(challenge.state)) throw fail('AGE_CHALLENGE_STATE', 'Challenge is not awaiting a result');
  const appeal = challenge.state === 'appeal_open';
  const attempts = challenge.attempts + 1;
  // Keep only the minimal fields; never documents, images or DOB (normalizeResult already refuses them).
  const kept = result && { provider: result.provider, outcome: result.outcome, verifiedAt: result.verifiedAt, method: result.method, level: result.level, reference: result.reference };
  if (ageAssurance.satisfies(result, challenge.requiredLevel))
    return { challenge: { ...challenge, state: 'passed', attempts, result: kept, restricted: false },
      accountEffect: appeal ? 'restore_eligibility_after_appeal' : 'lift_age_restriction' };
  // Confirmed under 18 only from a method approved for the jurisdiction (never facial estimation).
  if (result && result.outcome === 'confirmed_under_18' && confirmingMethods(approvedConfirmingMethods).has(result.method))
    return { challenge: { ...challenge, state: 'under_18', attempts, result: kept, restricted: true,
      closedAt: appeal ? challenge.closedAt : closedAt(now), appealUsed: appeal || challenge.appealUsed === true }, accountEffect: 'close_under_18' };
  // error / not_verified / lower level / non-approved method: never a pass, never a closure.
  if (appeal) return { challenge: { ...challenge, attempts, result: kept },
    accountEffect: attempts >= MAX_ATTEMPTS ? 'manual_review_required' : 'hold_erasure_during_appeal' };
  return { challenge: { ...challenge, state: 'inconclusive', attempts, result: kept },
    accountEffect: attempts >= MAX_ATTEMPTS ? 'manual_review_required' : 'allow_retry' };
}

/** The account holder declares (or confirms) a DOB showing under 18 during a challenge: same D33 closure path. */
function confirmUnder18(challenge, { now = new Date() } = {}) {
  if (!challenge || TERMINAL.has(challenge.state) || challenge.state === 'appeal_open') throw fail('AGE_CHALLENGE_STATE', 'Challenge already resolved');
  return { challenge: { ...challenge, state: 'under_18', restricted: true, closedAt: closedAt(now) }, accountEffect: 'close_under_18' };
}

/** One appeal of an under-18 determination, within the window. The account stays closed and restricted; erasure is
 *  held; the appeal needs a high-assurance 18+ result. A self-declared under-18 DOB cannot be appealed this way. */
function appealUnder18(challenge, { now = new Date(), selfDeclared = false } = {}) {
  if (!challenge || challenge.state !== 'under_18') throw fail('AGE_CHALLENGE_STATE', 'Only an under-18 determination can be appealed');
  if (challenge.appealUsed === true) throw fail('AGE_CHALLENGE_APPEAL_USED', 'This determination has already been appealed');
  if (selfDeclared || !challenge.result) throw fail('AGE_CHALLENGE_APPEAL_SELF_DECLARED', 'A self-declared under-18 date is corrected through the privacy contact, not an age-check appeal');
  const deadline = Date.parse(challenge.closedAt) + APPEAL_WINDOW_DAYS * 864e5;
  if (!Number.isFinite(deadline) || now.getTime() > deadline) throw fail('AGE_CHALLENGE_APPEAL_WINDOW', 'The appeal window has ended');
  return { challenge: { ...challenge, state: 'appeal_open', appealUsed: true, requiredLevel: 'high', restricted: true, attempts: 0 },
    accountEffect: 'hold_erasure_during_appeal' };
}

function dismiss(challenge, reason) {
  if (!challenge || TERMINAL.has(challenge.state)) throw fail('AGE_CHALLENGE_STATE', 'Challenge already resolved');
  if (typeof reason !== 'string' || reason.trim().length < 10) throw fail('AGE_CHALLENGE_REASON', 'Dismissal needs a recorded reason');
  // On an open appeal, a dismissal is the manual-review outcome "determination was wrong" -> restore eligibility.
  return { challenge: { ...challenge, state: 'dismissed', restricted: false, resolutionNote: reason.trim() },
    accountEffect: challenge.state === 'appeal_open' ? 'restore_eligibility_after_appeal' : 'lift_age_restriction' };
}

function expire(challenge) {
  if (!challenge || !['open', 'inconclusive'].includes(challenge.state)) throw fail('AGE_CHALLENGE_STATE', 'Only open challenges expire');
  // A required restriction stays in place; an unrestricted challenge expires without penalty but stays on record.
  return { challenge: { ...challenge, state: 'expired' }, accountEffect: challenge.restricted ? 'keep_age_restriction' : 'none' };
}

module.exports = Object.freeze({ BASES, STATES, MAX_ATTEMPTS, APPEAL_WINDOW_DAYS, open, applyResult, confirmUnder18,
  appealUnder18, dismiss, expire });
