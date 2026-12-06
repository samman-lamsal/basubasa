'use strict';
// D33 (REVIEW ONLY): Basubasa V1 = 18+ worldwide. Pure-function tests for backend/services/ageEligibility.js.
const test = require('node:test'), assert = require('node:assert/strict'), path = require('node:path');
const age = require(path.join(__dirname, '..', 'backend/services/ageEligibility'));

test('exact 18th birthday is eligible; the day before is not', () => {
  assert.equal(age.classifyDob('2008-11-07', '2026-11-07').status, 'eligible');
  assert.equal(age.classifyDob('2008-11-08', '2026-11-07').status, 'underage');
  assert.equal(age.ageOn('2008-11-08', '2026-11-07'), 17);
});

test('29 February birthdays reach 18 on 1 March in non-leap years', () => {
  assert.equal(age.ageOn('2008-02-29', '2026-02-28'), 17);
  assert.equal(age.ageOn('2008-02-29', '2026-03-01'), 18);
  assert.equal(age.classifyDob('2008-02-29', '2026-02-28').status, 'underage');
  assert.equal(age.classifyDob('2008-02-29', '2026-03-01').status, 'eligible');
  assert.equal(age.ageOn('2012-02-29', '2030-02-28'), 17);
  assert.equal(age.ageOn('2012-02-29', '2030-03-01'), 18);
  assert.equal(age.ageOn('2012-02-29', '2032-02-29'), 20); // leap year: the birthday itself counts
});

test('year-end boundary', () => {
  assert.equal(age.ageOn('2008-12-31', '2026-12-30'), 17);
  assert.equal(age.ageOn('2008-12-31', '2026-12-31'), 18);
  assert.equal(age.ageOn('2008-01-01', '2026-01-01'), 18);
});

test('invalid, impossible and future dates are rejected (never treated as eligible)', () => {
  for (const bad of ['2008-02-30', '2007-02-29', '2008-13-01', '2008-00-10', '08-01-01', '2008/01/01', '2008-1-1', ' 2008-01-01', 'abc', 12345, {}, []])
    assert.equal(age.classifyDob(bad, '2026-11-07').status, 'invalid', String(bad));
  assert.equal(age.classifyDob('2026-11-08', '2026-11-07').status, 'invalid');   // tomorrow
  assert.equal(age.classifyDob('2099-01-01', '2026-11-07').status, 'invalid');
  assert.equal(age.classifyDob('1900-01-01', '2026-11-07').status, 'invalid');   // > 120
  for (const missing of [undefined, null, '']) assert.equal(age.classifyDob(missing, '2026-11-07').status, 'missing');
});

test('UTC calendar date is used regardless of server timezone', () => {
  assert.equal(age.utcToday(new Date('2026-11-06T23:30:00-05:00')), '2026-11-07');
  assert.equal(age.utcToday(new Date('2026-11-07T00:30:00+05:45')), '2026-11-06'); // Nepal, just after midnight
  assert.throws(() => age.utcToday(new Date('nope')));
});

test('account status from stored DOB: unknown / eligible / ineligible; never invents a value', () => {
  assert.equal(age.accountAgeStatus(null, '2026-11-07'), 'unknown');
  assert.equal(age.accountAgeStatus(undefined, '2026-11-07'), 'unknown');
  assert.equal(age.accountAgeStatus('1990-05-05', '2026-11-07'), 'eligible');
  assert.equal(age.accountAgeStatus('2010-05-05', '2026-11-07'), 'ineligible');
  assert.equal(age.accountAgeStatus('2030-01-01', '2026-11-07'), 'unknown');
  assert.equal(age.MIN_ACCOUNT_AGE, 18);
});
