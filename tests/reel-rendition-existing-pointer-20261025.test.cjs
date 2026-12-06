'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {validateSnapshot,SNAPSHOT_SQL}=require('../backend/services/reelAudioPrivateRendition');
const id='ce842dfd-d88c-4dbf-bf16-d40ad3594b6e';
const owner='ae842dfd-d88c-4dbf-bf16-d40ad3594b6e';
const source='de842dfd-d88c-4dbf-bf16-d40ad3594b6e';
const row={id,status:'mute_queued',muted_video_media_id:null,video_media_id:source,
 source_video_media_id:source,account_id:owner,owner_account_id:owner,
 deleted_at:null,storage_provider:'r2',media_status:'ready',media_deleted_at:null,
 object_key:`reels/videos/${source}.mp4`,size_bytes:2048};
test('existing muted rendition is rejected before replacement preparation',()=>{
 assert.doesNotThrow(()=>validateSnapshot(row,id));
 assert.throws(()=>validateSnapshot({...row,muted_video_media_id:source},id),/not eligible/);
 assert.throws(()=>validateSnapshot({...row,muted_video_media_id:''},id),/not eligible/);
});
test('both initial and locked snapshot queries carry the existing rendition pointer',()=>{
 assert.match(SNAPSHOT_SQL.split(/\bFROM\b/i)[0],/\bc\.muted_video_media_id\b/);
});
