'use strict';
// No production entry point or R2 import. A separately reviewed, immutable
// version + atomic idempotency storage adapter is REQUIRED before activation.
const crypto=require('node:crypto');
const RELEASE_APPROVED_IN_SOURCE=false;
const uuid=x=>typeof x==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(x);
function validate(j){
 if(!j||!uuid(j.media_id)||!uuid(j.owner_id)||!uuid(j.token)||!uuid(j.operation_id)||
  !['sealed','uncertain'].includes(j.state)||typeof j.lease_until!=='string'||!Number.isFinite(Date.parse(j.lease_until))||!Number.isSafeInteger(Number(j.bytes))||Number(j.bytes)<1||Number(j.bytes)>100000000||
  !/^[0-9a-f]{64}$/.test(j.sha256)||!['images','reels'].includes(j.bucket_kind)||
  ![`posts/images/${j.media_id}.webp`,`avatars/${j.media_id}.webp`,`reels/thumbnails/${j.media_id}.webp`,`reels/videos/${j.media_id}.mp4`].includes(j.object_key)||
  j.bucket_kind!==(j.object_key.startsWith('reels/')?'reels':'images'))throw Error('INVALID_DELETION_BINDING');
 return j;
}
function createReviewWorker({pool,storage,timeoutMs=10000}){
 if(storage?.contract!=='immutable-version-idempotent-delete-v1'||!Number.isInteger(timeoutMs)||timeoutMs<1||timeoutMs>15000)throw Error('REVIEWED_CONDITIONAL_STORAGE_REQUIRED');
 const call=async(name,args)=>{const placeholders=args.map((_,i)=>'$'+(i+1)).join(',');
  const r=await pool.query(`SELECT public.basubasa_retention_${name}_v1(${placeholders}) AS result`,args);
  if(r.rowCount!==1)throw Error('INVALID_CAPABILITY_RESULT');return r.rows[0].result;};
 async function runOne(mediaId){
  if(!uuid(mediaId))throw Error('INVALID_MEDIA');
  const claim=await call('claim',[mediaId]);if(!claim)return 'not_claimed';
  const j=validate(claim);const args={kind:j.bucket_kind,key:j.object_key};
  const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),timeoutMs);
  let outcome='uncertain';
  const requireAuthority=()=>{if(controller.signal.aborted||Date.parse(j.lease_until)<=Date.now())throw Error('LEASE_OR_TIMEOUT_EXPIRED');};
  try{
   requireAuthority();
   const head=await storage.head({...args,signal:controller.signal});
   if(head===null)outcome='absent';
   else if(typeof head.versionId!=='string'||!head.versionId||typeof head.etag!=='string'||!head.etag||Number(head.bytes)!==Number(j.bytes)||
     (j.etag!==null&&head.etag!==j.etag))outcome='identity_mismatch';
   else{
    const hash=crypto.createHash('sha256');let count=0;
    const body=await storage.readVersion({...args,versionId:head.versionId,signal:controller.signal});
    try{for await(const chunk of body){if(controller.signal.aborted)throw Error('TIMEOUT');count+=chunk.length;if(count>Number(j.bytes))throw Error('OVERSIZE');hash.update(chunk);}}
    finally{body.destroy?.();}
    if(count!==Number(j.bytes)||hash.digest('hex')!==j.sha256)outcome='identity_mismatch';
    else if((requireAuthority(),!await call('begin',[mediaId,j.token])))return 'lease_or_hold_denied';
    else{
     requireAuthority();
     // begin is a committed durable I/O boundary. All later uncertainty stays
     // non-attachable. Replays use the SAME immutable operation ID and version.
     const result=await storage.deleteVersion({...args,versionId:head.versionId,etag:head.etag,operationId:j.operation_id,signal:controller.signal});
     if(result==='not_applied')outcome='not_applied';
     else if(result==='identity_mismatch')outcome='identity_mismatch';
     else if(result==='deleted'||result==='already_deleted'){
      outcome=(await storage.head({...args,signal:controller.signal}))===null?'absent':'identity_mismatch';
     }
    }
   }
  }catch{outcome='uncertain';}finally{clearTimeout(timer);}
  // Never retry a database completion whose acknowledgement is unavailable.
  // The durable lease and the next identity/absence inspection reconcile it.
  try{return await call('finish',[mediaId,j.token,outcome])?outcome:'stale_lease';}
  catch{return 'completion_unknown';}
 }
 async function runBatch(limit=10){
  if(!Number.isInteger(limit)||limit<1||limit>100)throw Error('BOUNDED_BATCH_REQUIRED');
  const r=await pool.query('SELECT public.basubasa_retention_due_v1($1) AS id',[limit]);
  const results=[];for(const row of r.rows)results.push({mediaId:row.id,outcome:await runOne(row.id)});return results;
 }
 return Object.freeze({runOne,runBatch});
}
async function schedulePage(pool,{after=null,limit=25}={}){
 if((after!==null&&!uuid(after))||!Number.isInteger(limit)||limit<1||limit>100)throw Error('BOUNDED_PAGE_REQUIRED');
 const page=await pool.query('SELECT public.basubasa_retention_candidates_v1($1,$2) AS id',[after,limit]);
 const results=[];for(const {id} of page.rows){
  const r=await pool.query('SELECT public.basubasa_retention_schedule_v1($1) AS outcome',[id]);results.push({mediaId:id,outcome:r.rows[0].outcome});
 }
 return {results,nextCursor:page.rows.length===limit?page.rows.at(-1).id:null};
}
function signHold(user,{operation,mediaId,holdId,category,expiresAt},key){
 if(!user||!uuid(user.id)||!uuid(user.sessionId)||!Number.isInteger(user.authVersion)||user.authVersion<0||
 !uuid(mediaId)||!uuid(holdId)||!['place','release'].includes(operation)||!['legal','moderation','abuse'].includes(category)||
 !Number.isSafeInteger(expiresAt)||typeof key!=='string'||!/^[a-f0-9]{64}$/.test(key))throw Error('INVALID_HOLD_SCOPE');
 const body=JSON.stringify(['basubasa-retention-hold-v1',user.id,user.sessionId,user.authVersion,operation,mediaId,holdId,category,expiresAt,null,crypto.randomUUID(),Math.floor(Date.now()/1000)+25]);
 return {body,mac:crypto.createHmac('sha256',Buffer.from(key,'hex')).update(body).digest('hex')};
}
module.exports={isProductionEnabled:()=>RELEASE_APPROVED_IN_SOURCE,createReviewWorker,schedulePage,signHold,validate};
