'use strict';
// Offline tests for adSafetyService.js — mock pool, no real DB.
const test = require('node:test');
const assert = require('node:assert/strict');
const adSafety = require('../backend/services/adSafetyService');

test('adSafetyService: exports expected API', () => {
  assert.equal(typeof adSafety.checkAdEligibility, 'function');
  assert.equal(typeof adSafety.markContentIneligible, 'function');
  assert.equal(typeof adSafety.enforceMinorAdRestrictions, 'function');
  assert.equal(typeof adSafety.checkAccountMonetization, 'function');
  assert.equal(typeof adSafety.recordCopyrightStrike, 'function');
  assert.ok(Object.isFrozen(adSafety));
});

test('adSafetyService: checkAdEligibility rejects invalid input', async () => {
  const mockPool = {query: async () => ({rowCount: 0, rows: []})};
  const result = await adSafety.checkAdEligibility(mockPool, 'invalid', '12345678-1234-1234-8234-123456789abc');
  assert.equal(result.eligible, false);
  assert.equal(result.reason, 'invalid_input');
});

test('adSafetyService: checkAdEligibility fails closed with clearance_required when no clearance exists', async () => {
  const mockPool = {query: async () => ({rowCount: 0, rows: []})};
  const result = await adSafety.checkAdEligibility(mockPool, 'post', '12345678-1234-1234-8234-123456789abc');
  assert.equal(result.eligible, false);
  assert.equal(result.reason, 'clearance_required');
});

test('adSafetyService: checkAdEligibility returns eligible when verified adult clearance exists', async () => {
  const mockPool = {
    query: async () => ({
      rowCount: 1,
      rows: [{
        eligible: true,
        ineligibility_reason: null,
        date_of_birth: '1990-01-01',
        is_minor: false,
        age_verified_at: '2020-01-01T00:00:00.000Z',
        age_verified_dob: '1990-01-01',
        age_verification_method: 'trusted_manual_review_v1'
      }]
    })
  };
  const result = await adSafety.checkAdEligibility(mockPool, 'reel', '12345678-1234-1234-8234-123456789abc');
  assert.equal(result.eligible, true);
  assert.equal(result.reason, null);
});

test('adSafetyService: checkAdEligibility fails closed on error', async () => {
  const mockPool = {query: async () => { throw new Error('db down'); }};
  const result = await adSafety.checkAdEligibility(mockPool, 'post', '12345678-1234-1234-8234-123456789abc');
  assert.equal(result.eligible, false);
  assert.equal(result.reason, 'check_failed');
});

test('adSafetyService: markContentIneligible rejects invalid reason', async () => {
  const mockPool = {query: async () => ({rowCount: 1})};
  const result = await adSafety.markContentIneligible(mockPool, 'post', '12345678-1234-1234-8234-123456789abc', 'bogus_reason');
  assert.equal(result, false);
});

test('adSafetyService: markContentIneligible succeeds with valid reason', async () => {
  let insertedSql = null;
  const mockPool = {
    query: async (sql) => {
      insertedSql = sql;
      return {rowCount: 1};
    }
  };
  const result = await adSafety.markContentIneligible(
    mockPool, 'post', '12345678-1234-1234-8234-123456789abc', 'violence', 'moderator', '12345678-1234-1234-8234-123456789abc'
  );
  assert.equal(result, true);
  assert.ok(insertedSql.includes('basubasa_ad_eligibility'));
});

test('adSafetyService: checkAccountMonetization returns not_enrolled for unknown account', async () => {
  const mockPool = {query: async () => ({rowCount: 0, rows: []})};
  const result = await adSafety.checkAccountMonetization(mockPool, '12345678-1234-1234-8234-123456789abc');
  assert.equal(result.eligible, false);
  assert.equal(result.status, 'not_enrolled');
});

test('adSafetyService: checkAccountMonetization returns active status', async () => {
  const mockPool = {
    query: async () => ({
      rowCount: 1,
      rows: [{
        status: 'active',
        account_status: 'active',
        account_deletion_requested_at: null,
        account_deactivated_at: null,
        monetization_enabled: true,
        meets_follower_threshold: true,
        meets_content_threshold: true,
        no_active_strikes: true,
        account_age_eligible: true,
        parental_consent_required: false,
        copyright_strikes: 0,
        copyright_strike_limit: 3,
        active_strike_exists: false,
        date_of_birth: '1990-01-01',
        is_minor: false,
        age_verified_at: '2020-01-01T00:00:00.000Z',
        age_verified_dob: '1990-01-01',
        age_verification_method: 'trusted_manual_review_v1'
      }]
    })
  };
  const result = await adSafety.checkAccountMonetization(mockPool, '12345678-1234-1234-8234-123456789abc');
  assert.equal(result.eligible, true);
  assert.equal(result.status, 'active');
  assert.equal(result.copyrightStrikes, 0);
});

test('adSafetyService: recordCopyrightStrike uses transaction', async () => {
  let committed = false;
  const mockClient = {
    query: async (sql) => {
      if (sql === 'BEGIN') return;
      if (sql === 'COMMIT') { committed = true; return; }
      if (sql === 'ROLLBACK') return;
      if (sql === 'SELECT id FROM public.accounts WHERE id=$1 FOR UPDATE') return {rowCount:1,rows:[{id:'12345678-1234-1234-8234-123456789abc'}]};
      if (sql.includes('INSERT INTO public.basubasa_copyright_strikes')) return {rowCount: 1};
      if (sql.includes('SELECT COUNT')) return {rowCount:1,rows: [{n: 1}]};
      if (sql.includes('INSERT INTO public.basubasa_account_monetization')) return {rowCount: 1};
      return {rowCount: 0, rows: []};
    },
    release: () => {}
  };
  const mockPool = {connect: async () => mockClient};
  const result = await adSafety.recordCopyrightStrike(
    mockPool, '12345678-1234-1234-8234-123456789abc', '12345678-1234-1234-8234-123456789abc'
  );
  assert.ok(result);
  assert.equal(result.strikes, 1);
  assert.equal(committed, true);
});
