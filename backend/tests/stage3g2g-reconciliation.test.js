'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const {reviewRows,SQL,MAX_CANDIDATES}=require('../services/storyVideoIntentReconciler');
function row(status='uploading'){
 const id=crypto.randomUUID();return {media_id:id,object_key:`reels/videos/${id}.mp4`,status,recorded_media_id:null};
}
test('stale uploaded R2 objects are candidates, NEVER delete instructions',async()=>{
 const t=await reviewRows([row()],{head:async()=>({ContentLength:3000})});
 assert.equal(t.remote_present,1);assert.equal(t.uploading,1);assert.equal(Object.hasOwn(t,'delete'),false);
});
test('404 and NoSuchKey mean absent only during optional mocked HEAD',async()=>{
 const t=await reviewRows([row('needs_reconciliation')],{head:async()=>{throw Object.assign(new Error('missing'),{$metadata:{httpStatusCode:404}})}});
 assert.equal(t.remote_missing,1);assert.equal(t.needs_reconciliation,1);
});
test('403, throttling and network failures remain unknown, not absent',async()=>{
 const t=await reviewRows([row(),row()],{head:async()=>{throw Object.assign(new Error('unavailable'),{$metadata:{httpStatusCode:403}})}});
 assert.equal(t.remote_unknown,2);assert.equal(t.remote_missing,0);
});
test('invalid or mismatched keys must never be sent to HEAD',async()=>{
 const a=row(),b=row();a.object_key='users/secrets.mp4';b.object_key=`reels/videos/${crypto.randomUUID()}.mp4`;
 let called=0;const t=await reviewRows([a,b],{head:async()=>{called++;return {ContentLength:1}}});
 assert.equal(t.invalid_key,2);assert.equal(called,0);
});
test('unexpected media records are protected from object existence operations',async()=>{
 const a=row();a.recorded_media_id=a.media_id;
 let called=0;const t=await reviewRows([a],{head:async()=>{called++;return {ContentLength:1}}});
 assert.equal(t.inconsistent_database_reference,1);assert.equal(called,0);
});
test('default stage never contacts R2, only counts candidates',async()=>{
 const t=await reviewRows([row('uploading'),row('needs_reconciliation'),row('committed')]);
 assert.equal(t.not_checked,3);assert.equal(t.committed_without_media,1);
});
test('candidate limit enforced to bound later read-only network checks',async()=>{
 assert.match(SQL,/BEGIN READ ONLY|SELECT/i);assert.match(SQL,/48 hours/);
 assert.match(SQL,/LIMIT \$1::integer/);
 await assert.rejects(()=>reviewRows(Array(MAX_CANDIDATES+1).fill(row())),/Unbounded/);
});
