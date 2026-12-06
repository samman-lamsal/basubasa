'use strict';
// Source-level regression of terminal retry exhaustion. No database, R2,
// actual media, AI provider or production cron job is accessed.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const sourcePath = path.resolve(__dirname, '../backend/services/mediaSafetyVideoWorker.js');
const text = fs.readFileSync(sourcePath, 'utf8');

function buildWorker(attempts, updateRowCount = 1, readerPresent = true) {
  const calls = [];
  const logs = [];
  const jobId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const owner = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const lease = '2026-10-20T12:00:00.000Z';
  const media = {
    id: jobId, purpose: 'reel', owner_account_id: owner,
    object_key: 'reels/videos/aaaaaaaa.mp4', storage_provider: 'r2',
    media_type: 'video', mime_type: 'video/mp4', status: 'ready',
    deleted_at: null, account_status: 'active', size_bytes: 1000
  };
  const pool = {
    async query(sql, values = []) {
      // Real scannerChildSafetyBoundary catalog proof (both child-safety triggers installed).
      if (sql.includes('FROM pg_trigger t')) return {rowCount:1, rows:[{n:2}]};
      calls.push({sql, values});
      if (sql.includes('WITH picked AS')) {
        assert.equal(values.length, 1);
        assert.equal(values[0], readerPresent);
        return readerPresent
          ? {rowCount:1, rows:[{media_id:jobId, attempts, lease_expires_at:lease}]}
          : {rowCount:0, rows:[]};
      }
      if (sql.includes('SELECT m.id, m.purpose')) return {rowCount:1, rows:[media]};
      if (sql.includes('UPDATE media_safety_jobs') && sql.includes('SET status = $3')) {
        return {rowCount:updateRowCount, rows:[]};
      }
      throw Error('Unexpected SQL shape in test fixture');
    }
  };
  const deny = Object.assign(new Error('Synthetic test scanner refused bytes'), {code:'TestScannerDenied'});
  const fsAsync = {
    async mkdtemp() {return '/synthetic/private-moderation-dir';},
    async rm() {return undefined;}
  };
  const supplied = {
    '../db': pool,
    './safeErrorLog': {logError(){}},
    './scannerChildSafetyBoundary': require('../backend/services/scannerChildSafetyBoundary'),
    './scanVideoFrameFindings': require('../backend/services/scanVideoFrameFindings'),
    './moderationFailureCode': require('../backend/services/moderationFailureCode'),
    './mediaSafetyLeaseRecovery': {async recoverExpiredProcessingLeases(){return 0;}},
    './storyReviewEligibility': {pendingStoryVideoSQL:'FALSE'},
    './mutedRenditionReviewEligibility': {preparedMutedRenditionSQL:'FALSE'},
    './openaiModeration': {async moderateImageBuffer(){throw Error('Should not call AI scanner');}},
    './reviewMediaStorageBinding': {reviewMediaStorageBinding(){return {kind:'reels',key:media.object_key};}},
    'node:fs/promises':fsAsync
  };
  function requireForTest(name) {
    if (Object.hasOwn(supplied, name)) return supplied[name];
    if (!name.startsWith('node:')) throw Error('Unexpected module '+name);
    return require(name);
  }
  const module = {exports:{}};
  const context = {
    require:requireForTest, module, exports:module.exports, Buffer,
    console:{log(v){logs.push(String(v));},warn(v){logs.push(String(v));}},
    process:{env:{NODE_ENV:'test'}}
  };
  vm.runInNewContext(text, context, {filename:sourcePath, timeout:1000});
  return {worker:module.exports, calls, logs, deny};
}

async function runFailure(attempts, rowCount=1) {
  const runtime=buildWorker(attempts,rowCount);
  await assert.rejects(
    runtime.worker.runOne({readVerifiedR2Bytes:async()=>{throw runtime.deny;}}),
    err => err.code === (rowCount === 0 ? undefined : 'TestScannerDenied') &&
      (rowCount !== 0 || err.message === 'VideoFailureLeaseLost')
  );
  const update = runtime.calls.find(x => x.sql.includes('SET status = $3'));
  assert.ok(update, 'failure transition must be persisted under the lease');
  assert.match(update.sql, /status = 'processing'/);
  assert.match(update.sql, /lease_expires_at/);
  assert.equal(update.values[0], 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  assert.equal(update.values[1], '2026-10-20T12:00:00.000Z');
  assert.equal(update.values[3], 'ScannerReadOrModelFailure', 'provider-controlled error code must be sanitized');
  return update;
}

test('first failed R2 video scan remains retryable, with no completed timestamp', async()=>{
  const update = await runFailure(1);
  assert.equal(update.values[2], 'error');
  assert.equal(update.values[4], false);
});

test('second failed R2 video scan remains retryable, with no completed timestamp', async()=>{
  const update = await runFailure(2);
  assert.equal(update.values[2], 'error');
  assert.equal(update.values[4], false);
});

test('third failed R2 video scan is held for human review; no approval occurs', async()=>{
  const update = await runFailure(3);
  assert.equal(update.values[2], 'review');
  assert.equal(update.values[4], true);
  assert.doesNotMatch(text, /public_delivery_approved_at\s*=\s*NOW\(\)/i);
  assert.doesNotMatch(text, /UPDATE\s+reels\s+SET\s+published/i);
});

test('lease mismatch rejects the failure transition rather than fabricating review', async()=>{
  const update = await runFailure(3,0);
  assert.equal(update.values[2], 'review');
});

test('unattested default scanner does not select R2 jobs for retry', async()=>{
  const runtime = buildWorker(3,1,false);
  await runtime.worker.runOne();
  assert.ok(runtime.calls.some(x=>x.sql.includes('WITH picked AS') && x.values[0] === false));
  assert.equal(runtime.calls.filter(x=>x.sql.includes('SET status = $3')).length,0);
});
