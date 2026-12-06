'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {signReview,lockMediaReviewAuthorization,assertLiveReviewSession}=require('../backend/services/mediaReviewAuthorization');
const id=n=>`10000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const user={id:id(3),sessionId:id(4),authVersion:2};
process.env.BASUBASA_MEDIA_REVIEW_KEY_HEX=crypto.randomBytes(32).toString('hex');
test('proof binds actor, session, version, media, decision, nonce and deadline',()=>{
 const p=signReview(user,id(1),'approve');const d=JSON.parse(p.body);
 assert.deepEqual(d.slice(0,6),['basubasa-media-review-v1',id(3),id(4),2,id(1),'approve']);
 assert.match(d[6],/^[a-f0-9-]{36}$/);assert(d[7]>Date.now()/1000);
 assert.equal(p.mac,crypto.createHmac('sha256',Buffer.from(process.env.BASUBASA_MEDIA_REVIEW_KEY_HEX,'hex')).update(p.body).digest('hex'));
});
test('invalid trusted context or scope denied before SQL',async()=>{
 for(const u of [null,{...user,sessionId:null},{...user,authVersion:-1}])await assert.rejects(lockMediaReviewAuthorization({query(){throw Error('SQL must not run');}},u,id(1),'approve'),{code:'MEDIA_REVIEW_AUTHORIZATION_UNAVAILABLE'});
 assert.throws(()=>signReview(user,id(1),'publish'));
 assert.throws(()=>signReview(user,id(1),'approve',''));
});
test('only scoped capability is used; no direct lock fallback',async()=>{
 const calls=[];const c={query:async(sql,args)=>{calls.push({sql,args});return {rowCount:1,rows:[{result:{outcome:'ok',ownerAccountId:id(2)}}]};}};
 assert.equal((await lockMediaReviewAuthorization(c,user,id(1),'reject')).ownerAccountId,id(2));
 assert.equal(calls.length,1);assert.match(calls[0].sql,/basubasa_media_review_authorize_v1/);
});
test('database failure remains distinguishable; malformed result fails closed',async()=>{
 const e=Object.assign(Error('synthetic'),{code:'42501'});
 await assert.rejects(lockMediaReviewAuthorization({query:async()=>{throw e;}},user,id(1),'approve'),x=>x===e);
 await assert.rejects(lockMediaReviewAuthorization({query:async()=>({rowCount:1,rows:[{result:{outcome:'ok'}}]})},user,id(1),'approve'));
});
test('final session check requires true database permit state',async()=>{
 for(const live of [false,null,undefined,'true'])await assert.rejects(assertLiveReviewSession({query:async()=>({rowCount:1,rows:[{live}]})},user));
 await assertLiveReviewSession({query:async()=>({rowCount:1,rows:[{live:true}]})},user);
});
