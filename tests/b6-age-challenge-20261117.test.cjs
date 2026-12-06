'use strict';
// B6 (REVIEW ONLY): age-challenge escalation state machine (separate from content moderation).
const test = require('node:test'), assert = require('node:assert/strict'), path = require('node:path');
const ch = require(path.join(__dirname, '..', 'backend/services/ageChallenge'));
const aa = require(path.join(__dirname, '..', 'backend/services/ageAssuranceProvider'));
const NOW = new Date('2026-11-07T12:00:00Z');
const res = raw => aa.normalizeResult('acme', raw, NOW);
const verified = level => res({ outcome: 'verified_18_plus', verifiedAt: '2026-11-07T11:00:00Z', method: 'facial_age_estimation', level, reference: 'r1' });

test('a credible underage report opens a challenge WITHOUT restriction by default', () => {
  const c = ch.open({ basis: 'underage_report' });
  assert.equal(c.state, 'open'); assert.equal(c.restricted, false);
});

test('restriction outside regulatory requirements needs a recorded reason; regulatory basis always restricts', () => {
  assert.throws(() => ch.open({ basis: 'risk_signal', restrict: true }), e => e.code === 'AGE_CHALLENGE_RESTRICT_REASON');
  assert.equal(ch.open({ basis: 'risk_signal', restrict: true, restrictReason: 'Multiple credible reports plus self-statement' }).restricted, true);
  assert.equal(ch.open({ basis: 'regulatory_requirement' }).restricted, true);
  assert.throws(() => ch.open({ basis: 'just_because' }), e => e.code === 'AGE_CHALLENGE_BASIS');
});

test('successful 18+ verification restores the account (restriction lifted)', () => {
  const c = ch.open({ basis: 'regulatory_requirement' });
  const r = ch.applyResult(c, verified('standard'));
  assert.equal(r.challenge.state, 'passed'); assert.equal(r.challenge.restricted, false); assert.equal(r.accountEffect, 'lift_age_restriction');
  assert.deepEqual(Object.keys(r.challenge.result).sort(), ['level', 'method', 'outcome', 'provider', 'reference', 'verifiedAt']);
});

test('verification below the required level is not a pass', () => {
  const c = ch.open({ basis: 'regulatory_requirement', requiredLevel: 'high' });
  assert.equal(ch.applyResult(c, verified('standard')).challenge.state, 'inconclusive');
  assert.equal(ch.applyResult(c, verified('high')).challenge.state, 'passed');
});

test('confirmed under 18 closes the account; an estimate below threshold is NOT a confirmation', () => {
  const c = ch.open({ basis: 'underage_report' });
  const confirmed = res({ outcome: 'confirmed_under_18', verifiedAt: '2026-11-07T11:00:00Z', method: 'id_document', level: 'high', reference: 'r2' });
  assert.equal(ch.applyResult(c, confirmed).accountEffect, 'close_under_18');
  const estimate = res({ outcome: 'confirmed_under_18', verifiedAt: '2026-11-07T11:00:00Z', method: 'facial_age_estimation', level: 'standard' });
  assert.equal(estimate.outcome, 'error'); // refused at normalisation
  assert.equal(ch.applyResult(c, estimate).challenge.state, 'inconclusive');
  assert.equal(ch.applyResult(c, res({ outcome: 'not_verified' })).accountEffect, 'allow_retry');
});

test('errors allow retry, then manual review after the attempt limit (never an automatic pass or closure)', () => {
  let c = ch.open({ basis: 'risk_signal' });
  for (let i = 1; i <= ch.MAX_ATTEMPTS; i++) {
    const r = ch.applyResult(c, res(null));
    assert.equal(r.challenge.state, 'inconclusive');
    assert.equal(r.accountEffect, i >= ch.MAX_ATTEMPTS ? 'manual_review_required' : 'allow_retry');
    c = r.challenge;
  }
});

test('dismissal needs a reason and lifts any restriction; expiry keeps a required restriction only', () => {
  const r = ch.open({ basis: 'regulatory_requirement' });
  assert.throws(() => ch.dismiss(r, 'no'), e => e.code === 'AGE_CHALLENGE_REASON');
  assert.equal(ch.dismiss(r, 'Report found to be mistaken identity').accountEffect, 'lift_age_restriction');
  assert.equal(ch.expire(r).accountEffect, 'keep_age_restriction');
  assert.equal(ch.expire(ch.open({ basis: 'underage_report' })).accountEffect, 'none');
});

test('resolved challenges cannot be reopened through the same record', () => {
  const passed = ch.applyResult(ch.open({ basis: 'underage_report' }), verified('standard')).challenge;
  assert.throws(() => ch.applyResult(passed, verified('standard')), e => e.code === 'AGE_CHALLENGE_STATE');
  assert.throws(() => ch.confirmUnder18(passed), e => e.code === 'AGE_CHALLENGE_STATE');
});

// ---- D34 final review adjustments ----
const confirmedDoc = () => res({ outcome: 'confirmed_under_18', verifiedAt: '2026-11-07T11:00:00Z', method: 'id_document', level: 'high', reference: 'r9' });

test('confirmed under 18 closes immediately (restricted, controlled closure) and records the closure time', () => {
  const r = ch.applyResult(ch.open({ basis: 'underage_report' }), confirmedDoc(), { now: NOW });
  assert.equal(r.accountEffect, 'close_under_18'); assert.equal(r.challenge.restricted, true);
  assert.equal(r.challenge.closedAt, NOW.toISOString());
});

test('one appeal within the window: account stays closed, erasure held, high assurance required', () => {
  const closed = ch.applyResult(ch.open({ basis: 'underage_report' }), confirmedDoc(), { now: NOW }).challenge;
  const a = ch.appealUnder18(closed, { now: new Date('2026-11-20T00:00:00Z') });
  assert.equal(a.challenge.state, 'appeal_open'); assert.equal(a.accountEffect, 'hold_erasure_during_appeal');
  assert.equal(a.challenge.restricted, true); assert.equal(a.challenge.requiredLevel, 'high');
  assert.equal(ch.applyResult(a.challenge, verified('standard')).accountEffect, 'hold_erasure_during_appeal'); // not enough
  const ok = ch.applyResult(a.challenge, verified('high'));
  assert.equal(ok.challenge.state, 'passed'); assert.equal(ok.accountEffect, 'restore_eligibility_after_appeal'); assert.equal(ok.challenge.restricted, false);
  const again = ch.applyResult(a.challenge, confirmedDoc());
  assert.equal(again.challenge.state, 'under_18'); assert.equal(again.challenge.appealUsed, true);
  assert.throws(() => ch.appealUnder18(again.challenge, { now: new Date('2026-11-21T00:00:00Z') }), e => e.code === 'AGE_CHALLENGE_APPEAL_USED');
});

test('appeal refused after the window, and for self-declared under-18 dates', () => {
  const closed = ch.applyResult(ch.open({ basis: 'underage_report' }), confirmedDoc(), { now: NOW }).challenge;
  assert.throws(() => ch.appealUnder18(closed, { now: new Date('2026-12-08T00:00:01Z') }), e => e.code === 'AGE_CHALLENGE_APPEAL_WINDOW');
  const self = ch.confirmUnder18(ch.open({ basis: 'underage_report' }), { now: NOW }).challenge;
  assert.throws(() => ch.appealUnder18(self, { now: NOW }), e => e.code === 'AGE_CHALLENGE_APPEAL_SELF_DECLARED');
});

test('manual review on appeal can restore eligibility (dismissal with a recorded reason)', () => {
  const closed = ch.applyResult(ch.open({ basis: 'underage_report' }), confirmedDoc(), { now: NOW }).challenge;
  const a = ch.appealUnder18(closed, { now: NOW }).challenge;
  assert.equal(ch.dismiss(a, 'Manual review: provider matched the wrong document').accountEffect, 'restore_eligibility_after_appeal');
});

test('evidence strength: a jurisdiction list cannot make facial estimation confirming; non-approved methods are inconclusive', () => {
  const c = ch.open({ basis: 'regulatory_requirement' });
  const digital = res({ outcome: 'confirmed_under_18', verifiedAt: '2026-11-07T11:00:00Z', method: 'digital_id', level: 'high' });
  assert.equal(ch.applyResult(c, digital, { approvedConfirmingMethods: ['id_document'] }).challenge.state, 'inconclusive');
  assert.equal(ch.applyResult(c, digital, { approvedConfirmingMethods: ['digital_id', 'facial_age_estimation'] }).challenge.state, 'under_18');
  const fakeEstimate = { provider: 'acme', outcome: 'confirmed_under_18', verifiedAt: NOW.toISOString(), method: 'facial_age_estimation', level: 'high', reference: null };
  assert.equal(ch.applyResult(c, fakeEstimate, { approvedConfirmingMethods: ['facial_age_estimation'] }).challenge.state, 'inconclusive');
});

test('data minimisation: kept result has only outcome, time, provider/reference and method/level', () => {
  const r = ch.applyResult(ch.open({ basis: 'underage_report' }), { ...verified('standard'), documentImage: 'x', dob: '1990-01-01' });
  assert.deepEqual(Object.keys(r.challenge.result).sort(), ['level', 'method', 'outcome', 'provider', 'reference', 'verifiedAt']);
});
