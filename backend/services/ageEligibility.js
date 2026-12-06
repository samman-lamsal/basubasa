'use strict';
// REVIEW ONLY (D33, owner decision 2026-11-07): Basubasa V1 minimum account age = 18+ WORLDWIDE.
// Present in source but UNWIRED until review_proposals/20261116_D33_age18_REVIEW_ONLY.patch is approved.
// Pure functions only (no I/O). Ages are computed on CALENDAR DATES in UTC so every server agrees regardless of its
// local timezone. A person born on 29 February becomes 18 on 1 March in non-leap years (they are not 18 on 28 Feb).
// The PostgreSQL trigger in 20261116_D33_age18_REVIEW_ONLY.sql re-checks with the database clock (authoritative).

const MIN_ACCOUNT_AGE = 18;
const MAX_PLAUSIBLE_AGE = 120;

/** 'YYYY-MM-DD' that is a real calendar date, else null. */
function calendarDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(s + 'T00:00:00.000Z');
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === s ? s : null;
}

/** Today's calendar date in UTC. */
function utcToday(now = new Date()) {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new Error('Invalid clock');
  return now.toISOString().slice(0, 10);
}

/** Whole years between dob and today (both 'YYYY-MM-DD'), or null if invalid or dob is in the future. */
function ageOn(dob, today) {
  const b = calendarDate(dob), t = calendarDate(today);
  if (!b || !t || b > t) return null;
  // Compare month-day strings: a birthday not yet reached this year subtracts one. For 02-29 in a non-leap year,
  // '02-28' < '02-29' (not yet) and '03-01' > '02-29' (reached), giving the 1 March convention.
  return Number(t.slice(0, 4)) - Number(b.slice(0, 4)) - (t.slice(5) < b.slice(5) ? 1 : 0);
}

/** Classify a submitted date of birth for registration / age confirmation. */
function classifyDob(dob, today) {
  if (dob === undefined || dob === null || dob === '') return { status: 'missing', age: null };
  if (!calendarDate(dob)) return { status: 'invalid', age: null };
  const age = ageOn(dob, today);
  if (age === null) return { status: 'invalid', age: null };           // future date
  if (age > MAX_PLAUSIBLE_AGE) return { status: 'invalid', age: null };
  if (age < MIN_ACCOUNT_AGE) return { status: 'underage', age };
  return { status: 'eligible', age };
}

/** Account-level state from the stored DOB ('YYYY-MM-DD' text or null): unknown | eligible | ineligible. */
function accountAgeStatus(storedDob, today) {
  if (storedDob === null || storedDob === undefined) return 'unknown';
  const c = classifyDob(storedDob, today);
  return c.status === 'eligible' ? 'eligible' : c.status === 'underage' ? 'ineligible' : 'unknown';
}

module.exports = Object.freeze({ MIN_ACCOUNT_AGE, MAX_PLAUSIBLE_AGE, calendarDate, utcToday, ageOn, classifyDob, accountAgeStatus });
