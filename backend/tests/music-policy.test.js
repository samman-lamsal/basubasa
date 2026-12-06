'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseSearch, parseLimit, parsePage, escapeLike, validTrackId, canOfferTrack } = require('../services/musicPolicy');
test('music search terms are bounded and SQL LIKE metacharacters escaped', () => {
  assert.equal(parseSearch('  chill   beats  '), 'chill beats');
  assert.equal(parseSearch('a'), null);
  assert.equal(parseSearch('a'.repeat(81)), null);
  assert.equal(parseSearch('a\nfoo'), null);
  assert.equal(parseSearch('%_\\'), '%_\\');
  assert.equal(escapeLike('%_\\'), '\\%\\_\\\\');
});
test('limits, pagination, IDs reject unsafe inputs', () => {
  assert.equal(parseLimit(undefined), 15);
  assert.equal(parseLimit('30'), 30);
  assert.equal(parseLimit('31'), null);
  assert.equal(parseLimit('-1'), null);
  assert.equal(parseLimit('1;DROP'), null);
  assert.equal(parsePage('101'), null);
  assert.equal(parsePage('0'), 0);
  assert.equal(validTrackId('not-a-uuid'), false);
  assert.equal(validTrackId('123e4567-e89b-42d3-a456-426614174000'), true);
});
const approved = {
 status:'approved', rights_verified_at:'2026-10-01T00:00:00Z',
 rights_evidence_ref:'private-license/2026-1', audio_object_key:'music/test-1',
 preview_object_key:'music/preview-1', rights_revoked_at:null,
 sync_allowed:true, ugc_allowed:true, ads_allowed:true,
 mobile_allowed:true, worldwide_allowed:true, preview_allowed:true,
 license_starts_at:null, license_expires_at:null
};
test('music is hidden without every necessary approved right', () => {
  assert.equal(canOfferTrack(approved), true);
  for(const key of ['sync_allowed','ugc_allowed','ads_allowed','mobile_allowed',
    'worldwide_allowed','preview_allowed']) {
    assert.equal(canOfferTrack({...approved,[key]:false}),false,key);
  }
  for(const key of ['rights_verified_at','rights_evidence_ref','audio_object_key',
    'preview_object_key']) assert.equal(canOfferTrack({...approved,[key]:null}),false,key);
  assert.equal(canOfferTrack({...approved,status:'pending'}),false);
  assert.equal(canOfferTrack({...approved,rights_revoked_at:'2026-10-02T00:00:00Z'}),false);
  assert.equal(canOfferTrack({...approved,license_expires_at:'2026-10-02T00:00:00Z'}),false);
  assert.equal(canOfferTrack({...approved,license_starts_at:'2099-01-01T00:00:00Z'}),false);
});
