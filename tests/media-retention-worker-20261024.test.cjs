'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const api=require('../backend/services/retentionCleanupWorker_REVIEW_ONLY.cjs');
test('legacy or unconditional storage cannot construct the new worker',()=>{
 assert.equal(api.isProductionEnabled(),false);
 for(const storage of [{},{deleteObject(){}},{contract:'r2'}])assert.throws(()=>api.createReviewWorker({pool:{},storage}));
});
test('object binding rejects another media key, bucket or unbounded size',()=>{
 const id=crypto.randomUUID(),j={media_id:id,owner_id:crypto.randomUUID(),token:crypto.randomUUID(),operation_id:crypto.randomUUID(),state:'sealed',lease_until:new Date(Date.now()+60000).toISOString(),bytes:123,sha256:'aa'.repeat(32),bucket_kind:'images',object_key:`avatars/${id}.webp`};
 assert.equal(api.validate(j),j);
 for(const bad of [{...j,object_key:`avatars/${crypto.randomUUID()}.webp`},{...j,bucket_kind:'reels'},{...j,bytes:100000001},{...j,state:'deleted'}])assert.throws(()=>api.validate(bad));
});
test('hold signatures bind the verified session and exact bounded request',()=>{
 const u={id:crypto.randomUUID(),sessionId:crypto.randomUUID(),authVersion:0},r={operation:'place',mediaId:crypto.randomUUID(),holdId:crypto.randomUUID(),category:'abuse',expiresAt:Math.floor(Date.now()/1000)+300},key='33'.repeat(32);
 const p=api.signHold(u,r,key),d=JSON.parse(p.body);assert.equal(d[1],u.id);assert.equal(d[2],u.sessionId);assert.equal(d[5],r.mediaId);
 assert.equal(p.mac,crypto.createHmac('sha256',Buffer.from(key,'hex')).update(p.body).digest('hex'));
 assert.throws(()=>api.signHold({...u,sessionId:null},r,key));assert.throws(()=>api.signHold(u,{...r,category:'forever'},key));
});
