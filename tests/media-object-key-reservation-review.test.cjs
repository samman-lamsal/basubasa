'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const proposal = '20261017_media_object_key_reservation_REVIEW_ONLY.sql';
const sql = fs.readFileSync(path.join(root, 'review_proposals', proposal), 'utf8');
const deletion = fs.readFileSync(path.join(root,'backend/services/mediaCleanupObjectRemover.js'),'utf8');

test('key reservation is review-only, not an activated migration', () => {
  assert.match(sql,/REVIEW ONLY\. NOT A MIGRATION/);
  assert.equal(fs.existsSync(path.join(root, 'backend/migrations', proposal)), false);
  assert.doesNotMatch(sql,/^\s*GRANT\s+/im);
  assert.doesNotMatch(sql,/\bDELETE\s+FROM\s+public\.media_assets\b/i);
});
test('storage key reservation has independently retained identity and uniqueness',()=>{
  assert.match(sql,/CREATE TABLE public\.basubasa_media_object_key_reservations_v1/);
  assert.match(sql,/PRIMARY KEY \(storage_provider, object_key\)/);
  assert.match(sql,/UNIQUE \(original_media_id\)/);
  assert.match(sql,/NO FK to media_assets/);
  assert.match(sql,/\('local','object_storage','r2'\)/);
});
test('existing asset identities are backfilled without conflict bypass',()=>{
  assert.match(sql,/SELECT storage_provider, object_key, id FROM public\.media_assets/);
  assert.doesNotMatch(sql,/ON CONFLICT\s+DO NOTHING/i);
});
test('future asset insertion reserves keys atomically after actual insertion',()=>{
  assert.match(sql,/AFTER INSERT ON public\.media_assets/);
  assert.match(sql,/INSERT INTO public\.basubasa_media_object_key_reservations_v1/);
  assert.match(sql,/VALUES \(NEW\.storage_provider, NEW\.object_key, NEW\.id\)/);
});
test('media row identity and historical reservations cannot be silently changed',()=>{
  assert.match(sql,/BEFORE UPDATE OF id, storage_provider, object_key ON public\.media_assets/);
  assert.match(sql,/IF NEW\.id IS DISTINCT FROM OLD\.id/);
  assert.match(sql,/BEFORE UPDATE OR DELETE ON public\.basubasa_media_object_key_reservations_v1/);
  assert.match(sql,/ERRCODE='55000'/);
});
test('prior physical deletion remains explicitly fenced, not enabled by proposal',()=>{
  assert.match(deletion,/MEDIA_LEASE_PROTOCOL_UNACCEPTED/);
  assert.match(sql,/no change to old deletion worker/i);
  assert.match(sql,/previously deleted/i);
  assert.match(sql,/upload intents/i);
  assert.match(sql,/outbox keys/i);
});
