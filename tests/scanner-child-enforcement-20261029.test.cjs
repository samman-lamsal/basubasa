'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
const {assertInstalled}=require('../backend/services/scannerChildSafetyBoundary');
const {normalizeVideoEvidence,makeExistingVideoSamplerAdapter}=require('../review_proposals/r2RestrictedVideoEvidence_REVIEW_ONLY.cjs');
const sql=fs.readFileSync('review_proposals/20261029_scanner_child_enforcement_REVIEW_ONLY.sql','utf8');
test('actual image status expression never classifies a child finding clear',()=>{
 const source=fs.readFileSync('backend/services/mediaSafetyWorker.js','utf8');
 const expression=source.split('const status =')[1].split(';')[0];
 const evaluate=result=>require('node:vm').runInNewContext(expression,{result});
 assert.equal(evaluate({decision:'candidate_clear',categories:{'sexual/minors':true}}),'review');
 assert.equal(evaluate({decision:'candidate_clear',categories:{'sexual/minors':false}}),'clear');
 assert.equal(evaluate({decision:'review',categories:{violence:true}}),'review');
});
for(const n of [0,1,3,null])test('missing or invalid installed enforcement refuses scanner: '+n,async()=>{await assert.rejects(assertInstalled({query:async()=>({rowCount:1,rows:[{n}]})}),{code:'SCANNER_CHILD_ENFORCEMENT_UNAVAILABLE'});});
test('catalog prerequisite is read-only and requires both protected triggers and A12',async()=>{await assertInstalled({async query(q){assert.match(q,/basubasa_admit_story_evidence/);assert.match(q,/NOT r.rolsuper/);assert.doesNotMatch(q,/GRANT|UPDATE |INSERT /);return {rowCount:1,rows:[{n:2}]};}});});
for(const categories of [[],['sexual/minors'],['violence']])test('actual video adapter preserves category evidence '+JSON.stringify(categories),async()=>{
 const bytes=Buffer.from('synthetic');const digest=require('node:crypto').createHash('sha256').update(bytes).digest('hex');
 const run=makeExistingVideoSamplerAdapter({scanVideo:async()=>({content_sha256:digest,scan_type:'sampled_video_frames',frames_scanned:1,further_review_required:true,review_frame_numbers:categories.length?[1]:[],triggered_categories:categories})});
 assert.deepEqual((await run(bytes,{})).triggered_categories,categories);
});
test('missing video category evidence fails closed',()=>{assert.throws(()=>normalizeVideoEvidence({decision:'review',model:'test-model',scan_type:'sampled_video_frames',frames_scanned:1,further_review_required:true,review_frame_numbers:[],flagged_frame_numbers:[]}));});
test('SQL uses canonical identities and idempotent independent holds in the same trigger statement',()=>{
 assert.match(sql,/VALUES\('automated_scan',m.owner_account_id,'media',m.id,m.id,'urgent'\)/);
 assert.match(sql,/media_id uuid PRIMARY KEY/);assert.match(sql,/ON CONFLICT\(media_id,reason\) DO UPDATE SET expires_at=NULL/);
 assert.match(sql,/receipt owner changed/);assert.match(sql,/NEW.status:='review'/);
 assert.doesNotMatch(sql,/EXCEPTION WHEN|GRANT .* TO socialapp/);
});
test('deletion, erasure and publication conflicts fail closed in source contract',()=>{
 assert.ok((sql.match(/NOWAIT/g)||[]).length>=3);assert.match(sql,/seal NOT IN \('sealed','quarantined'\)/);
 assert.match(sql,/status IN \('active','restricted'\) FOR UPDATE NOWAIT/);
 assert.match(sql,/Child safety review release not authorized.*ERRCODE='42501'/);
 assert.match(sql,/ELSE 'pending' END,public_delivery_approved_at=NULL/);
 assert.match(sql,/ON DELETE RESTRICT/);
});
test('unrelated unsafe findings do not create child incidents; ordinary hold failures are never swallowed',()=>{
 assert.match(sql,/IF NOT suspected THEN RETURN NEW/);assert.match(sql,/triggered_categories' \? 'sexual\/minors'/);
 assert.doesNotMatch(sql,/preservation_unconfirmed\s*[:=]|EXCEPTION WHEN/);
});
test('first positive frame is preserved without calling a later failing provider; bytes are zeroed',async()=>{
 const {scanVideoFrameFindings}=require('../backend/services/scanVideoFrameFindings');let calls=0;const held=[];
 const result=await scanVideoFrameFindings(['first','later'],{readFrame:async()=>{const b=Buffer.from('synthetic');held.push(b);return b;},moderate:async()=>{if(++calls>1)throw Error('later outage');return {decision:'review',categories:{'sexual/minors':true}};}});
 assert.deepEqual(result,{frames_scanned:1,review_frame_numbers:[1],triggered_categories:['sexual/minors']});assert.equal(calls,1);assert.ok(held.every(b=>b.every(x=>x===0)));
});
test('non-child unsafe frames remain review-only without child allegation; provider failure zeroes bytes',async()=>{
 const {scanVideoFrameFindings}=require('../backend/services/scanVideoFrameFindings');const b=Buffer.from('synthetic');
 const result=await scanVideoFrameFindings(['one'],{readFrame:async()=>Buffer.from('test'),moderate:async()=>({decision:'review',categories:{violence:true}})});
 assert.deepEqual(result.triggered_categories,[]);assert.deepEqual(result.review_frame_numbers,[1]);
 await assert.rejects(scanVideoFrameFindings(['one'],{readFrame:async()=>b,moderate:async()=>{throw Error('provider failure');}}));assert.ok(b.every(x=>x===0));
});
test('cleanup failure cannot overwrite positive video evidence, including logger failure',async()=>{
 const {finishVideoEvidence}=require('../backend/services/scanVideoFrameFindings');const summary={triggered_categories:['sexual/minors']};
 await finishVideoEvidence(summary,async()=>{throw Error('cleanup');},()=>{throw Error('logger');});
 assert.equal(summary.temporary_cleanup_failed,true);assert.deepEqual(summary.triggered_categories,['sexual/minors']);
 await assert.rejects(finishVideoEvidence(null,async()=>{throw Error('cleanup');},()=>{}),/cleanup/);
});
test('all result writers permit only child evidence for an already restricted account',()=>{
 for(const file of ['backend/services/mediaSafetyWorker.js','backend/services/mediaSafetyVideoWorker.js','review_proposals/20261020_restricted_r2_moderation_lease_REVIEW_ONLY.sql']){
  const source=fs.readFileSync(file,'utf8');assert.match(source,/a.status='restricted' AND \([^\n]*triggered_categories[^\n]*sexual\/minors/);
 }
});
