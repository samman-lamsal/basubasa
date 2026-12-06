"use strict";
const crypto=require('node:crypto');
const {isUuid}=require('./accessTokenPolicy');
function denied(){const e=new Error('Media review authorization unavailable');e.code='MEDIA_REVIEW_AUTHORIZATION_UNAVAILABLE';return e;}
function signReview(user,mediaId,decision,key=process.env.BASUBASA_MEDIA_REVIEW_KEY_HEX){
 if(!user||!isUuid(user.id)||!isUuid(user.sessionId)||!isUuid(mediaId)||
    !Number.isSafeInteger(user.authVersion)||user.authVersion<0||
    !['approve','reject','revoke'].includes(decision)||typeof key!=='string'||key.length!==64||!/^[a-f0-9]+$/.test(key))throw denied();
 const body=JSON.stringify(['basubasa-media-review-v1',user.id.toLowerCase(),user.sessionId.toLowerCase(),
  user.authVersion,mediaId.toLowerCase(),decision,crypto.randomUUID(),Math.floor(Date.now()/1000)+40]);
 return {body,mac:crypto.createHmac('sha256',Buffer.from(key,'hex')).update(body).digest('hex')};
}
// No UUID-only fallback. The capability owns account -> session -> media -> scan
// locks and a transaction-bound permit. No new schema is inferred or activated.
async function lockMediaReviewAuthorization(client,user,mediaId,decision){
 const proof=signReview(user,mediaId,decision);
 const q=await client.query('SELECT public.basubasa_media_review_authorize_v1($1::text,$2::text) AS result',[proof.body,proof.mac]);
 if(q.rowCount!==1)throw denied();
 if(q.rows[0]?.result?.outcome==='missing')return null;
 if(q.rows[0]?.result?.outcome!=='ok'||!isUuid(q.rows[0].result.ownerAccountId))throw denied();
 return Object.freeze({ownerAccountId:q.rows[0].result.ownerAccountId});
}
async function assertLiveReviewSession(client,user){
 const q=await client.query('SELECT public.basubasa_media_review_live_v1() AS live');
 if(q.rowCount!==1||q.rows[0]?.live!==true)throw denied();
}
module.exports={lockMediaReviewAuthorization,assertLiveReviewSession,signReview};
