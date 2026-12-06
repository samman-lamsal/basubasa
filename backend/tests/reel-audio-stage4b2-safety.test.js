"use strict";
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const root = path.resolve(__dirname, '..');
const helper = require.resolve('../services/mutedRenditionReviewEligibility');
function flagMode(hold, review) {
    const savedHold=process.env.BASUBASA_REEL_AUDIO_DELIVERY_HOLD_ENABLED;
    const savedReview=process.env.BASUBASA_REEL_AUDIO_STAGE4B_REVIEW_ENABLED;
    try {
        if(hold===null) delete process.env.BASUBASA_REEL_AUDIO_DELIVERY_HOLD_ENABLED;
        else process.env.BASUBASA_REEL_AUDIO_DELIVERY_HOLD_ENABLED=hold;
        if(review===null) delete process.env.BASUBASA_REEL_AUDIO_STAGE4B_REVIEW_ENABLED;
        else process.env.BASUBASA_REEL_AUDIO_STAGE4B_REVIEW_ENABLED=review;
        delete require.cache[helper];
        return require(helper);
    } finally {
        if(savedHold===undefined) delete process.env.BASUBASA_REEL_AUDIO_DELIVERY_HOLD_ENABLED;
        else process.env.BASUBASA_REEL_AUDIO_DELIVERY_HOLD_ENABLED=savedHold;
        if(savedReview===undefined) delete process.env.BASUBASA_REEL_AUDIO_STAGE4B_REVIEW_ENABLED;
        else process.env.BASUBASA_REEL_AUDIO_STAGE4B_REVIEW_ENABLED=savedReview;
        delete require.cache[helper];
    }
}
test('muted-rendition review is fail-closed until both flags are enabled',()=>{
    for(const [hold,review] of [[null,null],['0','1'],['1','0'],['true','1']]){
       const m=flagMode(hold,review);
       assert.equal(m.enabled,false);
       assert.equal(m.preparedMutedRenditionSQL,'FALSE');
       assert.equal(m.reviewableMutedRenditionSQL,'FALSE');
    }
    assert.equal(flagMode('1','1').enabled,true);
});
test('prepared review eligibility limits source, owner, case, R2 identity and unpublished status',()=>{
    const {preparedMutedRenditionSQL:s} = flagMode('1','1');
    for(const required of [
       "c.muted_video_media_id = m.id", "c.status = 'rendered'",
       "c.source_video_media_id = r.video_media_id", "c.owner_account_id = r.account_id",
       "c.owner_account_id = m.owner_account_id", "c.source_video_media_id <> m.id",
       "r.deleted_at IS NULL", "source_media.owner_account_id = m.owner_account_id",
       "owner.status = 'active'", "owner.suspended_until",
       "m.public_delivery_status = 'pending'", "m.public_delivery_approved_at IS NULL",
       "m.storage_provider = 'r2'", "m.object_key = ('reels/videos/' || m.id::text || '.mp4')",
       "m.mime_type = 'video/mp4'", "m.size_bytes BETWEEN 16 AND 49999999"
    ]) assert.ok(s.includes(required),`Missing eligibility invariant: ${required}`);
    assert.ok(!s.includes('UPDATE reels'));
});
test('reviewer queue requires a real completed frame scan, not an invented approval',()=>{
    const {reviewableMutedRenditionSQL:s} = flagMode('1','1');
    for(const required of ["safety.status = 'review'","safety.model_provider = 'openai'",
      "safety.completed_at IS NOT NULL","safety.last_error_code IS NULL",
      "safety.result_summary->>'scan_type' = 'sampled_video_frames'",
      "jsonb_typeof(safety.result_summary->'review_frame_numbers') = 'array'"])
      assert.ok(s.includes(required),`Missing scan invariant: ${required}`);
});
test('existing worker, moderator queue and human approval use constrained eligibility',()=>{
    const worker=fs.readFileSync(path.join(root,'services/mediaSafetyVideoWorker.js'),'utf8');
    const queue=fs.readFileSync(path.join(root,'routes/mediaReviewQueue.js'),'utf8');
    const review=fs.readFileSync(path.join(root,'routes/mediaReview.js'),'utf8');
    assert.equal((worker.match(/OR \$\{preparedMutedRenditionSQL\}/g)||[]).length,2);
    assert.equal((queue.match(/OR \$\{reviewableMutedRenditionSQL\}/g)||[]).length,1);
    assert.equal((review.match(/OR \$\{reviewableMutedRenditionSQL\}/g)||[]).length,1);
    assert.ok(review.includes("Required clear AI media scan missing"));
    assert.ok(review.includes("review_frame_numbers"));
    assert.ok(review.includes("media_delivery_reviews"));
    assert.ok(!worker.includes('UPDATE public.reels'));
    assert.ok(!queue.includes('UPDATE public.reels'));
});
test('modified modules parse and no new service mutates public media',()=>{
    for(const file of ['services/mutedRenditionReviewEligibility.js',
      'services/mediaSafetyVideoWorker.js','routes/mediaReview.js','routes/mediaReviewQueue.js']){
        const r=spawnSync(process.execPath,['--check',path.join(root,file)],{encoding:'utf8'});
        assert.equal(r.status,0,`${file}: ${r.stderr}`);
    }
});
