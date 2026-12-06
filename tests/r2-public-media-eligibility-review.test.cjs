'use strict';
// Review-only invariant tests. Real PostgreSQL behavior needs separate acceptance.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname,'..');
const source = fs.readFileSync(path.join(root,'backend/services/publicMediaAccess.js'),'utf8');
const route = fs.readFileSync(path.join(root,'backend/routes/media.js'),'utf8');
function load(returns=[]) {
  const calls=[];
  const moduleObj={exports:{}};
  const deps={
    '../db':{query:async(sql,params)=>{calls.push({sql,params});return {rows:returns};}},
    './mediaFlagOverride':require(path.join(root,'backend/services/mediaFlagOverride')),
    './reelAudioDeliveryHold':{deliveryHoldClause:a=>{assert.equal(a,'m');return ''; }},
    './postIdentity':{readablePostIdentitySQL:'p.account_id IS NOT NULL'}
  };
  vm.runInNewContext(source,{
    module:moduleObj,exports:moduleObj.exports,
    require:k=>{assert(Object.hasOwn(deps,k),`unexpected import: ${k}`);return deps[k]}
  },{filename:'publicMediaAccess.js'});
  return {findPublicMedia:moduleObj.exports.findPublicMedia,calls};
}
function query() {return load().findPublicMedia('11111111-1111-4111-8111-111111111111').then(()=>{});}
test('public R2 lookup requires latest moderator decision, not merely approved media flag',()=>{
  assert.match(source,/FROM media_delivery_reviews r/);
  assert.match(source,/WHERE r\.media_id = m\.id/);
  assert.match(source,/ORDER BY r\.created_at DESC, r\.id DESC\s+LIMIT 1\s+\) = 'approve'/);
  assert.match(source,/m\.public_delivery_status = 'approved'/);
  assert.match(source,/m\.public_delivery_approved_at IS NOT NULL/);
});
test('public R2 lookup requires completed error-free OpenAI scan',()=>{
  assert.match(source,/FROM media_safety_jobs j/);
  assert.match(source,/j\.media_id = m\.id/);
  assert.match(source,/j\.model_provider = 'openai'/);
  assert.match(source,/j\.completed_at IS NOT NULL/);
  assert.match(source,/j\.last_error_code IS NULL/);
});
test('image scan eligibility refuses flagged/nonarray category evidence',()=>{
  assert.match(source,/m\.mime_type = 'image\/webp'/);
  assert.match(source,/j\.status = 'clear'/);
  assert.match(source,/j\.result_summary->>'flagged' = 'false'/);
  assert.match(source,/jsonb_typeof\(j\.result_summary->'triggered_categories'\) = 'array'/);
  assert.match(source,/jsonb_array_length\(j\.result_summary->'triggered_categories'\) = 0/);
});
test('video eligibility requires sampled frame review and no flagged/review frames',()=>{
  for(const text of ["m.mime_type = 'video/mp4'","j.status = 'review'", "j.result_summary->>'scan_type' = 'sampled_video_frames'", "j.result_summary->'further_review_required' = 'true'::jsonb", "jsonb_array_length(j.result_summary->'review_frame_numbers') = 0", "jsonb_array_length(j.result_summary->'flagged_frame_numbers') = 0"]) {
    assert(source.includes(text),`missing ${text}`);
  }
});
test('public R2 route retains independent safety check and URL delivery release latch',()=>{
  assert.match(route,/process\.env\.BASUBASA_PUBLIC_R2_DELIVERY !== "1"/);
  assert.match(route,/const media = await findPublicMedia\(/);
  assert.match(route,/const publicSafety = await pool\.query\(/);
  assert.match(route,/if \(publicSafety\.rowCount !== 1\)/);
});
test('lookup only uses parameterized media/viewer identity and returns no row on denial',async()=>{
  const id='11111111-1111-4111-8111-111111111111';
  const viewer='22222222-2222-4222-8222-222222222222';
  const denied=load([]);
  assert.equal(await denied.findPublicMedia(id,viewer),null);
  assert.equal(denied.calls.length,1);
  assert.equal(denied.calls[0].params[0],id);
  assert.equal(denied.calls[0].params[1],viewer);
  assert.match(denied.calls[0].sql,/m\.id = \$1::uuid/);
  assert.match(denied.calls[0].sql,/\$2::uuid/);
  const allowed=load([{id,object_key:'posts/images/private.webp'}]);
  assert.equal((await allowed.findPublicMedia(id,viewer)).id,id);
});
