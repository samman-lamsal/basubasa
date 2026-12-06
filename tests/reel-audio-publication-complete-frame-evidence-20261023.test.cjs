'use strict';
// Source/transaction regression only. This test DOES NOT execute PostgreSQL,
// real scanner providers, R2, actual review authority or production publication.
const test = require('node:test');
const assert = require('node:assert/strict');
const {CLEAR_SCAN,enabled,publishApprovedMutedReel} = require('../backend/services/reelAudioPublication');
const uuid = n => `10000000-0000-4000-8000-${String(n).padStart(12,'0')}`;

test('muted Reel publication scan requires independently empty review and flagged frame arrays', () => {
  // Reject the formerly permissive "field absent is OK" variant.
  assert.doesNotMatch(CLEAR_SCAN,/NOT\s*\(\s*j\.result_summary\s*\?\s*'flagged_frame_numbers'\s*\)/);
  for (const field of ['review_frame_numbers','flagged_frame_numbers']) {
    const escaped = field.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
    const predicate = new RegExp(`CASE\\s+WHEN\\s+jsonb_typeof\\(j\\.result_summary->'${escaped}'\\)='array'\\s+THEN\\s+jsonb_array_length\\(j\\.result_summary->'${escaped}'\\)\\s+ELSE\\s+-1\\s+END\\s*=\\s*0`);
    assert.match(CLEAR_SCAN,predicate, `${field} must be present and an empty JSON array`);
  }
  assert.match(CLEAR_SCAN,/j\.completed_at IS NOT NULL AND j\.last_error_code IS NULL/);
  assert.match(CLEAR_SCAN,/j\.status='review' AND j\.model_provider='openai'/);
});

test('muted rendition publication remains disabled by default before any dependency access', async() => {
  const names = ['BASUBASA_REEL_AUDIO_DELIVERY_HOLD_ENABLED',
    'BASUBASA_REEL_AUDIO_STAGE4B_REVIEW_ENABLED',
    'BASUBASA_REEL_AUDIO_STAGE4B_PUBLISH_ENABLED'];
  const old = names.map(name => process.env[name]);
  try {
    for (const name of names) delete process.env[name];
    assert.equal(enabled(),false);
    let touched = false;
    await assert.rejects(publishApprovedMutedReel({caseId:uuid(1),
      pool:{query(){touched=true;throw Error('unexpected DB call')},connect(){touched=true;throw Error('unexpected pool connect')}},
      r2:{headObject(){touched=true;throw Error('unexpected R2 call')}}}), /disabled/);
    assert.equal(touched,false);
  } finally {
    names.forEach((name,i) => old[i] === undefined ? delete process.env[name] : process.env[name]=old[i]);
  }
});

test('a rejected current scan aborts the synthetic publisher without swapping Reel or writing audit', async() => {
  const names = ['BASUBASA_REEL_AUDIO_DELIVERY_HOLD_ENABLED',
    'BASUBASA_REEL_AUDIO_STAGE4B_REVIEW_ENABLED',
    'BASUBASA_REEL_AUDIO_STAGE4B_PUBLISH_ENABLED'];
  const old = names.map(name => process.env[name]);
  names.forEach(name => process.env[name]='1');
  const mediaId=uuid(5), owner=uuid(2), source=uuid(4), reelId=uuid(3),caseId=uuid(1);
  const snapshot={id:caseId,reel_id:reelId,owner_account_id:owner,
    source_video_media_id:source,muted_video_media_id:mediaId,case_status:'rendered',
    reel_owner_id:owner,video_media_id:source,reel_deleted_at:null,owner_status:'active',
    owner_not_suspended:true,source_owner_id:owner,source_status:'ready',source_deleted_at:null,
    muted_owner_id:owner,storage_provider:'r2',object_key:`reels/videos/${mediaId}.mp4`,
    media_type:'video',purpose:'reel',mime_type:'video/mp4',size_bytes:4096,
    muted_media_status:'ready',muted_deleted_at:null,
    public_delivery_status:'approved',public_delivery_approved_at:'2026-10-23T00:00:00Z'};
  const queries=[];
  let released=false;
  const client={async query(sql,args) {
    queries.push(sql);
    if(sql==='BEGIN'||sql==='ROLLBACK'||sql.startsWith('SET LOCAL')) return {rowCount:0,rows:[]};
    if(sql.includes('stage4b3-snapshot')) return {rowCount:1,rows:[snapshot]};
    if(sql.includes('stage4b3-clear-scan')) return {rowCount:0,rows:[]};
    throw Error('Unexpected synthetic DB query');
  },release(){released=true}};
  const pool={query:async()=>({rowCount:1,rows:[snapshot]}),connect:async()=>client};
  const r2={headObject:async()=>({ContentLength:4096,ContentType:'video/mp4'})};
  try {
    await assert.rejects(publishApprovedMutedReel({caseId,pool,r2}),/Genuine completed and clear media scan required/);
    assert.equal(queries.some(q => q.includes('stage4b3-swap')),false);
    assert.equal(queries.some(q => q.includes('stage4b3-audit')),false);
    assert.equal(queries.filter(q=>q==='ROLLBACK').length,1);
    assert.equal(queries.some(q=>q==='COMMIT'),false);
    assert.equal(released,true);
  } finally {
    names.forEach((name,i) => old[i] === undefined ? delete process.env[name] : process.env[name]=old[i]);
  }
});
