'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const review = fs.readFileSync(path.join(root, 'backend/routes/mediaReview.js'), 'utf8');
const local = fs.readFileSync(path.join(root, 'backend/routes/localMediaAuth.js'), 'utf8');
const queue = fs.readFileSync(path.join(root, 'backend/routes/mediaReviewQueue.js'), 'utf8');
const access = fs.readFileSync(path.join(root, 'backend/services/publicMediaAccess.js'), 'utf8');

function blockAfter(source, marker, endMarker) {
 const start = source.indexOf(marker);
 assert(start >= 0, `missing marker: ${marker}`);
 const end = source.indexOf(endMarker, start);
 assert(end > start, `missing end marker: ${endMarker}`);
 return source.slice(start,end);
}
function independentFlagReject(query, alias) {
 // Distinct array checks: the old CASE ... WHEN review_frames ... WHEN flagged_frames
 // silently ignored the second array whenever the first existed.
 assert.match(query, new RegExp(`jsonb_typeof\\(\\s*${alias}\\.result_summary->'flagged_frame_numbers'\\s*\\) = 'array'`));
 assert.match(query, new RegExp(`jsonb_array_length\\(\\s*${alias}\\.result_summary->'flagged_frame_numbers'\\s*\\) = 0`));
 assert.match(query, new RegExp(`${alias}\\.result_summary->'flagged_frame_numbers' IS NULL`));
 assert.match(query, new RegExp(`jsonb_array_length\\(\\s*${alias}\\.result_summary->\\s*'review_frame_numbers'\\s*\\)`));
}

test('local moderator approval checks both independent video evidence lists',()=>{
 const sql=blockAfter(review, '// LOCAL_VIDEO_AI_APPROVAL_V1','if (localSafety.rowCount !== 1)');
 independentFlagReject(sql,'j');
 assert.match(sql,/j\.result_summary->>'scan_type'/);
});
test('R2 moderator approval cannot ignore flagged frames when review frames empty',()=>{
 const sql=blockAfter(review,'// R2_AI_REVIEW_REQUIRED_V1','if (scan.rowCount !== 1)');
 independentFlagReject(sql,'j');
 assert.match(sql,/jsonb_typeof\(\s*j\.result_summary->\s*'review_frame_numbers'\s*\) = 'array'/);
});
test('local delivery checks both frame lists, and requires successful AI scanning',()=>{
 // localMediaAuth delegates to unified publicMediaAccess for local delivery scope
 assert.match(local,/findAuthorizedMedia\(match\[2\],req\.user\?\.id \|\| null,'local'\)/);
 assert.match(access,/jsonb_typeof\(\s*j\.result_summary->'flagged_frame_numbers'\s*\) = 'array'/);
 assert.match(access,/jsonb_array_length\(\s*j\.result_summary->'flagged_frame_numbers'\s*\) = 0/);
 assert.match(access,/jsonb_typeof\(\s*j\.result_summary->\s*'review_frame_numbers'\s*\) = 'array'/);
 assert.match(access,/jsonb_array_length\(\s*j\.result_summary->\s*'review_frame_numbers'\s*\) = 0/);
 assert.match(access,/j\.model_provider = 'openai'/);
 assert.match(access,/j\.completed_at IS NOT NULL/);
 assert.match(access,/j\.last_error_code IS NULL/);
});
test('local delivery requires latest moderator decision; old approval cannot override a revoke',()=>{
 assert.match(access,/SELECT r\.decision\s+FROM media_delivery_reviews r\s+WHERE r\.media_id = m\.id\s+ORDER BY r\.created_at DESC, r\.id DESC\s+LIMIT 1\s*\) = 'approve'/);
 assert.match(access,/m\.public_delivery_status = 'approved'/);
 assert.match(access,/m\.public_delivery_approved_at IS NOT NULL/);
});
test('pending story review queue does not advertise contradictory flagged video evidence',()=>{
 const sql=blockAfter(queue,'AND EXISTS (\n           SELECT 1 FROM media_safety_jobs j','OR ${reviewableMutedRenditionSQL}');
 independentFlagReject(sql,'j');
});
test('local delivery feature defaults to closed and public R2 route remains separate',()=>{
 assert.match(local,/process\.env\.BASUBASA_REQUIRE_LOCAL_MEDIA_APPROVAL === "1"/);
 assert.match(local,/process\.env\.BASUBASA_REQUIRE_LOCAL_MEDIA_APPROVAL !== "1"\) return res\.sendStatus\(403\)/);
 assert.match(local,/return media && media\.object_key === key/);
 const publicR2=fs.readFileSync(path.join(root,'backend/routes/media.js'),'utf8');
 assert.match(publicR2,/process\.env\.BASUBASA_PUBLIC_R2_DELIVERY !== "1"/);
});
