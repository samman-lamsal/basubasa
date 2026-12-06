'use strict';
const {logError:logFailureSafely}=require('../services/safeErrorLog');

const express=require('express');
const pool=require('../db');
const rightsReviewTransaction=require('../services/rightsReviewTransaction');
const {authorize}=require('../services/accountWriterTransaction');
const {assertModerationActorInTransaction}=require('../services/moderationActorTransactionGuard');
const {admitRightsEvidenceMedia}=require('../services/rightsEvidenceAdmission');
const requireAuth=require('../middleware/auth');
const requireModerator=require('../middleware/requireModerator');
const {
 validId,validateOpenCase,validateDecision,validateAppeal,canAppeal
}=require('../services/reelAudioRightsPolicy');
const router=express.Router();
async function writeOne(client,sql,parameters){
 const receipt=await client.query(sql,parameters);
 if(receipt?.rowCount!==1){
  const error=new Error('Audio rights write receipt unavailable');
  error.code='AUDIO_RIGHTS_WRITE_UNVERIFIED';throw error;
 }
 return receipt;
}
const err=(res,status,message)=>res.status(status).json({success:false,error:message});

router.use((req,res,next)=>{
 res.set({'Cache-Control':'private, no-store','Vary':'Authorization'});
 if(process.env.BASUBASA_REEL_AUDIO_RIGHTS_ENABLED!=='1')return err(res,404,'Not found');
 next();
});
async function transaction(req,fn,moderator=false){
 return rightsReviewTransaction(pool,async client=>{
  const revalidate=moderator?()=>assertModerationActorInTransaction(client,req,false):
    await authorize(client,[req.user.id],{user:req.user,allowRestricted:true});
  if(moderator)await revalidate();
  const outcome=await fn(client);
  if(outcome?.abort!==true)await revalidate();
  return outcome;
 },'abort');
}
const abort=(status,message)=>({abort:true,status,message});
const respond=(res,result)=>result.abort?err(res,result.status,result.message):res.status(result.status||200).json(result.data);
function serviceError(res,e){
 logFailureSafely('api.route','Reel audio rights service:',e.code||e.name||'Error');
 if(e.code==='23505')return err(res,409,'Case or appeal already exists');
 if(e.code==='55P03'||e.code==='57014')return err(res,503,'Review busy, please retry');
 return err(res,503,'Audio rights service temporarily unavailable');
}

// Owner-only case listing: no confidential evidence or claimant details.
router.get('/mine',requireAuth,async(req,res)=>{
 try {
  const r=await pool.query(`SELECT id,reel_id AS "reelId",basis,status,reason,
    decision_note AS "decisionNote",created_at AS "createdAt",muted_at AS "mutedAt"
    FROM public.basubasa_reel_audio_cases
    WHERE owner_account_id=$1 ORDER BY created_at DESC,id DESC LIMIT 50`,[req.user.id]);
  return res.json({success:true,cases:r.rows});
 }catch(e){return serviceError(res,e);}
});

router.post('/:caseId/appeal',requireAuth,async(req,res)=>{
 if(!validId(req.params.caseId))return err(res,400,'Invalid case ID');
 const appeal=validateAppeal(req.body);
 if(!appeal)return err(res,400,'Invalid appeal or declaration');
 try {
  const out=await transaction(req,async client=>{
   const r=await client.query(`SELECT * FROM public.basubasa_reel_audio_cases WHERE id=$1 FOR UPDATE`,[req.params.caseId]);
   if(!r.rowCount || r.rows[0].owner_account_id!==req.user.id)return abort(404,'Case not found');
   const c=r.rows[0];
   if(!canAppeal(c.status))return abort(409,'Audio case not eligible for appeal');
   // Reject a stale appeal for a Reel whose video changed after the report.
   const reel=await client.query(`SELECT video_media_id,account_id,deleted_at FROM public.reels WHERE id=$1 FOR UPDATE`,[c.reel_id]);
   if(!reel.rowCount || reel.rows[0].deleted_at!==null || reel.rows[0].account_id!==req.user.id)
    return abort(409,'Reel no longer available');
   // Publication replaces the source pointer only after status becomes muted.
   // Preserve appeals of that rendition, but never attach an old case to an
   // unrelated replacement video or accept malformed historical bindings.
   const expectedVideo=c.status==='muted'?c.muted_video_media_id:c.source_video_media_id;
   if(!validId(expectedVideo) || reel.rows[0].video_media_id!==expectedVideo ||
      (c.status==='muted' && (!validId(c.source_video_media_id) || expectedVideo===c.source_video_media_id)))
    return abort(409,'Reel source changed; re-review required');
   const inserted=await writeOne(client,`INSERT INTO public.basubasa_reel_audio_appeals
    (case_id,appellant_account_id,statement,signature,good_faith_attested)
    VALUES ($1,$2,$3,$4,true) RETURNING id`,[c.id,req.user.id,appeal.statement,appeal.signature]);
   await writeOne(client,`UPDATE public.basubasa_reel_audio_cases SET status='appeal_pending',updated_at=clock_timestamp() WHERE id=$1`,[c.id]);
   await writeOne(client,`INSERT INTO public.basubasa_reel_audio_events(case_id,actor_account_id,action) VALUES($1,$2,'appealed')`,[c.id,req.user.id]);
   return {status:201,data:{success:true,appealId:inserted.rows[0].id,status:'pending',notice:'Audio remains subject to review; restoration is not automatic'}};
  });return respond(res,out);
 }catch(e){return serviceError(res,e);}
});

// Separate moderator API; only reviewed rights claims can ever request muting.
const mod=express.Router();
mod.use(requireAuth,requireModerator);
router.use('/moderation',mod);

mod.get('/cases',async(req,res)=>{
 const status=typeof req.query.status==='string'?req.query.status:'pending';
 const statuses=new Set(['pending','dismissed','mute_queued','appeal_pending','rendered','muted','appeal_rejected','all']);
 if(!statuses.has(status))return err(res,400,'Invalid status');
 try {
  const r=await pool.query(`SELECT id,reel_id AS "reelId",owner_account_id AS "ownerAccountId",
    source_video_media_id AS "sourceVideoMediaId",basis,reason,evidence_ref AS "evidenceRef",
    status,created_at AS "createdAt" FROM public.basubasa_reel_audio_cases
    WHERE ($1='all' OR status=$1) ORDER BY created_at DESC,id DESC LIMIT 50`,[status]);
  return res.json({success:true,cases:r.rows});
 }catch(e){return serviceError(res,e);}
});

mod.post('/reels/:reelId/open',async(req,res)=>{
 if(!validId(req.params.reelId))return err(res,400,'Invalid Reel ID');
 const payload=validateOpenCase(req.body);
 if(!payload)return err(res,400,'Invalid verified-rights report');
 try {
  const out=await transaction(req,async client=>{
   const r=await client.query(`SELECT r.id,r.account_id,r.deleted_at,r.video_media_id,
      v.storage_provider,v.deleted_at AS media_deleted_at,v.status AS media_status
      FROM public.reels r JOIN public.media_assets v ON v.id=r.video_media_id
      WHERE r.id=$1 FOR UPDATE OF r`,[req.params.reelId]);
   if(!r.rowCount||r.rows[0].deleted_at!==null)return abort(404,'Reel not found');
   const reel=r.rows[0];
   if(reel.account_id===req.moderator.accountId)return abort(403,'Cannot review your own Reel');
   if(reel.storage_provider!=='r2' || reel.media_deleted_at!==null || reel.media_status!=='ready')
    return abort(409,'Reel requires verified private R2 delivery before audio enforcement');
   const admission=await admitRightsEvidenceMedia(client,[reel.video_media_id]);
   if(!admission.allowed)return abort(409,'Reel source evidence no longer available for preservation');
   const old=await client.query(`SELECT 1 FROM public.basubasa_reel_audio_cases
     WHERE reel_id=$1 AND status IN ('pending','mute_queued','rendered','muted','appeal_pending') LIMIT 1`,[reel.id]);
   if(old.rowCount)return abort(409,'Open audio case already exists');
   const result=await writeOne(client,`INSERT INTO public.basubasa_reel_audio_cases
    (reel_id,owner_account_id,source_video_media_id,opened_by_account_id,basis,reason,evidence_ref)
    VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id,status`,[
     reel.id,reel.account_id,reel.video_media_id,req.moderator.accountId,
     payload.basis,payload.reason,payload.evidenceRef
    ]);
   await writeOne(client,`INSERT INTO public.basubasa_reel_audio_events(case_id,actor_account_id,action)
      VALUES($1,$2,'opened')`,[result.rows[0].id,req.moderator.accountId]);
   return {status:201,data:{success:true,caseId:result.rows[0].id,status:'pending'}};
  },true);return respond(res,out);
 }catch(e){return serviceError(res,e);}
});
mod.post('/cases/:caseId/decision',async(req,res)=>{
 if(!validId(req.params.caseId))return err(res,400,'Invalid case ID');
 const payload=validateDecision(req.body);
 if(!payload)return err(res,400,'Invalid review decision');
 try {
  const out=await transaction(req,async client=>{
   const r=await client.query('SELECT * FROM public.basubasa_reel_audio_cases WHERE id=$1 FOR UPDATE',[req.params.caseId]);
   if(!r.rowCount)return abort(404,'Case not found');
   const c=r.rows[0];
   if(c.owner_account_id===req.moderator.accountId)return abort(403,'Cannot review your own Reel');
   if(c.status!=='pending')return abort(409,'Case already decided');
   const current=await client.query('SELECT video_media_id,account_id,deleted_at FROM public.reels WHERE id=$1 FOR UPDATE',[c.reel_id]);
   if(!current.rowCount || current.rows[0].deleted_at!==null ||
      current.rows[0].account_id!==c.owner_account_id ||
      current.rows[0].video_media_id!==c.source_video_media_id)
       return abort(409,'Reel source changed; re-review required');
   const nextStatus=payload.action==='dismiss'?'dismissed':'mute_queued';
   await writeOne(client,`UPDATE public.basubasa_reel_audio_cases SET status=$2,decision_note=$3,
       reviewed_by_account_id=$4,decided_at=clock_timestamp(),updated_at=clock_timestamp()
       WHERE id=$1`,[c.id,nextStatus,payload.note,req.moderator.accountId]);
   await writeOne(client,`INSERT INTO public.basubasa_reel_audio_events(case_id,actor_account_id,action,note)
      VALUES($1,$2,$3,$4)`,[c.id,req.moderator.accountId,nextStatus,payload.note]);
   return {data:{success:true,caseId:c.id,status:nextStatus,
     message:nextStatus==='mute_queued'?'Mute requested; no audio change has yet been published':'Case dismissed'}};
  },true);return respond(res,out);
 }catch(e){return serviceError(res,e);}
});

module.exports=router;
