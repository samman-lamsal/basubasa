'use strict';
// Offline query-contract checks. PostgreSQL behavioral acceptance is separate.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'backend/services/publicMediaAccess.js'), 'utf8');
const moderator = fs.readFileSync(path.join(root, 'backend/routes/mediaReview.js'), 'utf8');
const story = fs.readFileSync(path.join(root, 'backend/services/storyAccess.js'), 'utf8');

test('public R2 video requires explicit empty array of review frames', () => {
  assert.match(source,/jsonb_typeof\(j\.result_summary->'review_frame_numbers'\) = 'array'\s+AND jsonb_array_length\(j\.result_summary->'review_frame_numbers'\) = 0/);
  assert.doesNotMatch(source,/ELSE j\.result_summary->'review_frame_numbers' IS NULL/);
  assert.doesNotMatch(source,/jsonb_typeof\(j\.result_summary->'review_frame_numbers'\) = 'array'\s+OR/);
});

test('video scan remains bounded, completed, unflagged and requires explicit human approval', () => {
  assert.match(source,/j\.status = 'review'/);
  assert.match(source,/j\.result_summary->>'scan_type' = 'sampled_video_frames'/);
  assert.match(source,/j\.result_summary->>'frames_scanned'\) ~ '\^\(\[1-9\]\|1\[0-2\]\)\$'/);
  assert.match(source,/j\.result_summary->'further_review_required' = 'true'::jsonb/);
  assert.match(source,/WHEN jsonb_typeof\(j\.result_summary->'flagged_frame_numbers'\) = 'array'\s+THEN jsonb_array_length\(j\.result_summary->'flagged_frame_numbers'\) = 0/);
  assert.match(source,/FROM media_delivery_reviews r[\s\S]*?ORDER BY r\.created_at DESC, r\.id DESC/);
});

test('R2 lookup aligns with Story and moderator requirement for review-frame array', () => {
  assert.match(moderator,/jsonb_typeof\([\s\S]{0,150}'review_frame_numbers'[\s\S]{0,60}= 'array'/);
  assert.match(story,/jsonb_typeof\(j\.result_summary->'review_frame_numbers'\) = 'array'/);
  assert.match(source,/jsonb_typeof\(j\.result_summary->'review_frame_numbers'\) = 'array'/);
});

test('real lookup SQL contains fail-closed frame gate and still binds viewer and media ID', async () => {
  const calls=[];
  const mod={exports:{}};
  const dependencies={
    '../db':{query:async(sql,params)=>{calls.push({sql,params});return {rows:[]};}},
    './mediaFlagOverride':require('../backend/services/mediaFlagOverride'),
    './reelAudioDeliveryHold':{deliveryHoldClause:()=>''},
    './postIdentity':{readablePostIdentitySQL:'p.account_id IS NOT NULL'},
  };
  vm.runInNewContext(source,{module:mod,exports:mod.exports,require:key=>{
    assert(Object.hasOwn(dependencies,key));return dependencies[key];
  }});
  const media='391cb6f1-9d58-4af4-9e45-854c832a9d9a';
  const viewer='c61e8638-7562-4e75-b29f-a9a079b6ff74';
  const result=await mod.exports.findPublicMedia(media,viewer);
  assert.equal(result,null);
  assert.equal(calls.length,1);
  assert.deepEqual([...calls[0].params],[media,viewer]);
  assert.match(calls[0].sql,/AND jsonb_typeof\(j\.result_summary->'review_frame_numbers'\) = 'array'\s+AND jsonb_array_length\(j\.result_summary->'review_frame_numbers'\) = 0/);
  assert.match(calls[0].sql,/m\.id = \$1::uuid/);
  assert.match(calls[0].sql,/\$2::uuid/);
});
