'use strict';
// Static review guards ONLY. They do not run PostgreSQL or prove trigger order,
// concurrent writers, effective ACL, or physical evidence retention.
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const source=fs.readFileSync(path.resolve(__dirname,'../review_proposals/20261029_story_hold_no_seal_REVIEW_ONLY.sql'),'utf8');
test('proposal explicitly review only',()=>{
 assert.match(source,/NEVER run without independent SQL, role, trigger-order and PG18 approval/);
 assert.doesNotMatch(source,/\b(?:CREATE|ALTER)\s+(?:TABLE|ROLE)\b/i);
});
test('composite hold key is prerequisite and conflict target',()=>{
 assert.match(source,/ARRAY\['media_id','reason'\]/);
 assert.match(source,/ON CONFLICT \(media_id,reason\) DO UPDATE SET expires_at=NULL/);
});
test('absent seal can reach independent hold branch without false uncertainty',()=>{
 assert.match(source,/IF seal_state IS NOT NULL AND seal_state <> 'quarantined'/);
 assert.match(source,/INSERT INTO public\.basubasa_media_cleanup_holds/);
});
test('late/advanced states flag uncertainty rather than grant new hold',()=>{
 assert.match(source,/seal_state IN \('deleting','uncertain','deleted'\)/);
 assert.match(source,/queue_state IN \('tombstoned','retry','complete','uncertain'\)/);
 assert.match(source,/preservation_unconfirmed=true/);
});
test('missing media id cannot invent a hold',()=>{
 assert.match(source,/IF item IS NULL THEN/);
 assert.match(source,/IF NOT media_found/);
});
test('unexpected seal or queue state rejects before hold',()=>{
 assert.match(source,/RAISE EXCEPTION 'Unexpected active deletion seal state/);
 assert.match(source,/RAISE EXCEPTION 'Unexpected cleanup queue state/);
});
test('non-Story reasons remain untouched by closure branch',()=>{
 assert.match(source,/h\.reason='basubasa_story_report'/);
 assert.doesNotMatch(source,/ON CONFLICT \(media_id\) DO NOTHING/);
});
