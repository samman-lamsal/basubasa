'use strict';
const {logError:logFailureSafely}=require('../services/safeErrorLog');

const express=require('express');
const pool=require('../db');
const rightsReviewTransaction=require('../services/rightsReviewTransaction');
const {checkCopyrightNoticeAdmission}=require('../services/copyrightNoticeAdmission');
const {admitRightsEvidenceMedia}=require('../services/rightsEvidenceAdmission');
const {recordCopyrightStrikeInTransaction}=require('../services/adSafetyService');
const {authorize}=require('../services/accountWriterTransaction');
const {assertModerationActorInTransaction}=require('../services/moderationActorTransactionGuard');
const requireAuth=require('../middleware/auth');
const requireModerator=require('../middleware/requireModerator');
const requireAdmin=require('../middleware/requireAdmin');
const {UUID,validateNotice,validateAppeal,validateNote}=require('../services/copyrightValidation');
const router=express.Router();
// Each case/appeal transition and audit event must actually persist. A trigger
// or policy suppressing a write must not become a successful legal workflow.
async function writeOne(client,sql,parameters){
 const receipt=await client.query(sql,parameters);
 if(receipt?.rowCount!==1){
  const error=new Error('Copyright write receipt unavailable');
  error.code='COPYRIGHT_WRITE_UNVERIFIED';throw error;
 }
 return receipt;
}
const reply=(res,code,error)=>res.status(code).json({success:false,error});
const types={
 post:{table:'public.posts',media:['media_id']},
 reel:{table:'public.reels',media:['video_media_id','thumbnail_media_id']}
};
function backoff(res,e,where){
 logFailureSafely('api.route','Copyright '+where+':',e.code||e.name||'error');
 if(e.code==='23505')return reply(res,409,'A case or appeal already exists');
 if(e.code==='23514')return reply(res,409,'Media evidence or case state conflict');
 if(e.code==='55P03'||e.code==='57014')return reply(res,503,'Review service busy, please retry later');
 return reply(res,503,'Copyright service temporarily unavailable');
}
async function runTx(req,handler,moderator=false){
 return rightsReviewTransaction(pool,async client=>{
  const revalidate=moderator?()=>assertModerationActorInTransaction(client,req,false):
    await authorize(client,[req.user.id],{user:req.user,allowRestricted:true});
  if(moderator)await revalidate();
  const outcome=await handler(client);
  if(outcome?.rollback!==true)await revalidate();
  return outcome;
 },'rollback');
}
const tx=(req,handler,moderator=false)=>runTx(req,handler,moderator);
function reject(code,error){return {rollback:true,code,error};}
function result(res,out){return out.rollback?reply(res,out.code,out.error):res.status(out.http||200).json(out.json);}
const enabled=(req,res,next)=>{
 res.set({'Cache-Control':'private, no-store','Vary':'Authorization','X-Content-Type-Options':'nosniff'});
 if(process.env.BASUBASA_COPYRIGHT_ENABLED!=='1')return reply(res,404,'API endpoint not found');
 return next();
};
router.use(enabled);

// A verified Basubasa account submits a copyright complaint. This does NOT
// constitute a complete external-rights-holder notice intake mechanism.
router.post('/notices',requireAuth,async(req,res)=>{
 const notice=validateNotice(req.body);
 if(!notice)return reply(res,400,'Invalid copyright notice or declarations');
 try{
  const tx=(fn,isMod=false)=>runTx(req,fn,isMod);
  const out=await tx(async client=>{
   // Shared quota and cross-intake duplicate fence. Must remain inside tx.
   const gate=await checkCopyrightNoticeAdmission(
     client,req.user.id,notice.targetType,notice.targetId);
   if(!gate.allowed)return reject(gate.http,gate.error);
   const acc=await client.query('SELECT email FROM public.accounts WHERE id=$1',[req.user.id]);
   if(acc.rowCount!==1||typeof acc.rows[0].email!=='string')return reject(403,'Verified email required');
   const config=types[notice.targetType];
   const cols=config.media.join(',')+(notice.targetType==='post'?',expires_at':'');
   const target=await client.query(`SELECT id,account_id,deleted_at,${cols} FROM ${config.table}
      WHERE id=$1 FOR UPDATE`,[notice.targetId]);
   if(!target.rowCount||target.rows[0].deleted_at!==null ||
      (notice.targetType==='post' && target.rows[0].expires_at && new Date(target.rows[0].expires_at)<=new Date()))
      return reject(404,'Content not found');
   if(target.rows[0].account_id===req.user.id)return reject(403,'Use your account controls for your own content');
   const mediaIds=config.media.map(c=>target.rows[0][c]).filter(Boolean);
   const admission=await admitRightsEvidenceMedia(client,mediaIds);
   if(!admission.allowed)return reject(409,'Media evidence no longer available for preservation');
   const row=await writeOne(client,`INSERT INTO public.basubasa_copyright_cases
     (claimant_account_id,claimant_email_snapshot,claimant_legal_name,target_type,target_id,
      owner_account_id,media_id,secondary_media_id,work_description,rights_explanation,
      evidence_url,claimant_signature,good_faith_attested,accuracy_attested)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,true,true)
     RETURNING id,status,created_at`,[req.user.id,acc.rows[0].email,notice.legalName,
      notice.targetType,notice.targetId,target.rows[0].account_id,
      mediaIds[0]||null,mediaIds[1]||null,notice.workDescription,notice.rightsExplanation,
      notice.evidenceUrl,notice.signature]);
   const saved=row.rows[0];
   await writeOne(client,`INSERT INTO public.basubasa_copyright_events
     (case_id,actor_account_id,action) VALUES($1,$2,'notice_submitted')`,[saved.id,req.user.id]);
   return {http:201,json:{success:true,case:{id:saved.id,targetType:notice.targetType,
     targetId:notice.targetId,status:saved.status,createdAt:saved.created_at}}};
  });
  return result(res,out);
 }catch(e){return backoff(res,e,'notice submission');}
});

router.get('/notices/mine',requireAuth,async(req,res)=>{
 try{
  const r=await pool.query(`SELECT id,target_type AS "targetType",target_id AS "targetId",
    status,created_at AS "createdAt",closed_at AS "closedAt"
    FROM public.basubasa_copyright_cases WHERE claimant_account_id=$1
    ORDER BY created_at DESC,id DESC LIMIT 30`,[req.user.id]);
  return res.json({success:true,cases:r.rows});
 }catch(e){return backoff(res,e,'my notices');}
});

// Give the removed-content owner case IDs without revealing confidential claimant data.
router.get('/notices/against-me',requireAuth,async(req,res)=>{
 try{
  const r=await pool.query(`SELECT id,target_type AS "targetType",target_id AS "targetId",
    status,closed_at AS "closedAt" FROM public.basubasa_copyright_cases
    WHERE owner_account_id=$1 AND status='removed' ORDER BY closed_at DESC,id DESC LIMIT 30`,
    [req.user.id]);
  return res.json({success:true,cases:r.rows});
 }catch(e){return backoff(res,e,'owner notices');}
});

// Only the CURRENT owner of the removed account's content may ask for review.
// This is a platform appeal, not a formal DMCA counter-notification.
router.post('/notices/:caseId/appeal',requireAuth,async(req,res)=>{
 if(!UUID.test(req.params.caseId||''))return reply(res,400,'Invalid case ID');
 const appeal=validateAppeal(req.body);
 if(!appeal)return reply(res,400,'Invalid appeal or declaration');
 try{
  const tx=(fn,isMod=false)=>runTx(req,fn,isMod);
  const out=await tx(async client=>{
   const c=await client.query(`SELECT id,status,owner_account_id,target_type,target_id
     FROM public.basubasa_copyright_cases WHERE id=$1 FOR UPDATE`,[req.params.caseId]);
   if(!c.rowCount)return reject(404,'Case not found');
   const entry=c.rows[0];
   // Do not reveal case existence or other users' personal information.
   if(entry.owner_account_id!==req.user.id)return reject(404,'Case not found');
   if(entry.status!=='removed')return reject(409,'Only removed content can be appealed');
   const saved=await writeOne(client,`INSERT INTO public.basubasa_copyright_appeals
     (case_id,appellant_account_id,statement,signature,good_faith_attested)
     VALUES($1,$2,$3,$4,true) RETURNING id,status,created_at`,
     [entry.id,req.user.id,appeal.statement,appeal.signature]);
   await writeOne(client,`INSERT INTO public.basubasa_copyright_events
     (case_id,appeal_id,actor_account_id,action) VALUES($1,$2,$3,'appeal_submitted')`,
     [entry.id,saved.rows[0].id,req.user.id]);
   return {http:201,json:{success:true,appeal:{id:saved.rows[0].id,status:'pending',
      createdAt:saved.rows[0].created_at},notice:'Content remains removed during appeal review'}};
  });return result(res,out);
 }catch(e){return backoff(res,e,'appeal submission');}
});
router.get('/appeals/mine',requireAuth,async(req,res)=>{
 try{
  const r=await pool.query(`SELECT a.id,a.case_id AS "caseId",a.status,
     a.created_at AS "createdAt",a.decided_at AS "decidedAt"
    FROM public.basubasa_copyright_appeals a
    WHERE a.appellant_account_id=$1 ORDER BY a.created_at DESC LIMIT 30`,[req.user.id]);
  return res.json({success:true,appeals:r.rows});
 }catch(e){return backoff(res,e,'my appeals');}
});

const mod=express.Router();
mod.use(requireAuth,requireModerator);
router.use('/moderation',mod);
mod.get('/notices',async(req,res)=>{
 const status=typeof req.query.status==='string'?req.query.status:'pending';
 if(!['pending','reviewing','dismissed','removed','all'].includes(status))return reply(res,400,'Invalid status');
 const limit=Number(req.query.limit||20);
 if(!Number.isInteger(limit)||limit<1||limit>50)return reply(res,400,'Invalid limit');
 try{
  const r=await pool.query(`SELECT id,target_type AS "targetType",target_id AS "targetId",
   claimant_account_id AS "claimantAccountId",owner_account_id AS "ownerAccountId",
   work_description AS "workDescription",rights_explanation AS "rightsExplanation",
   evidence_url AS "evidenceUrl",status,
   reviewed_by_account_id AS "reviewerAccountId",decision_note AS "decisionNote",
   created_at AS "createdAt",closed_at AS "closedAt"
   FROM public.basubasa_copyright_cases WHERE ($1='all' OR status=$1)
   ORDER BY created_at DESC,id DESC LIMIT $2`,[status,limit]);
  return res.json({success:true,cases:r.rows});
 }catch(e){return backoff(res,e,'moderator list');}
});
// Legal contact fields are more sensitive than moderation case metadata.
mod.get('/notices/:caseId/private',requireAdmin,async(req,res)=>{
 if(!UUID.test(req.params.caseId||''))return reply(res,400,'Invalid case ID');
 try{
  const r=await pool.query(`SELECT id,claimant_email_snapshot AS "claimantEmail",
   claimant_legal_name AS "claimantLegalName",claimant_signature AS "signature"
   FROM public.basubasa_copyright_cases WHERE id=$1`,[req.params.caseId]);
  if(!r.rowCount)return reply(res,404,'Case not found');
  return res.json({success:true,legalContact:r.rows[0]});
 }catch(e){return backoff(res,e,'legal contact');}
});
mod.post('/notices/:caseId/:action',async(req,res)=>{
 const {caseId,action}=req.params;
 if(!UUID.test(caseId||'')||!['claim','dismiss','remove'].includes(action))return reply(res,404,'Action not found');
 const note=action==='claim'?null:validateNote(req.body);
 if(action!=='claim'&&!note)return reply(res,400,'A reasoned decision note is required');
 if(action==='claim' && req.body && (typeof req.body!=='object'||Array.isArray(req.body)||Object.keys(req.body).length))
    return reply(res,400,'Invalid claim body');
 try{
  const tx=(fn,isMod=false)=>runTx(req,fn,isMod);
  const out=await tx(async client=>{
   const c=await client.query('SELECT * FROM public.basubasa_copyright_cases WHERE id=$1 FOR UPDATE',[caseId]);
   if(!c.rowCount)return reject(404,'Case not found');
   const entry=c.rows[0];
   if([entry.owner_account_id,entry.claimant_account_id].includes(req.moderator.accountId))
      return reject(403,'Conflicted reviewer cannot decide this case');
   if(action==='claim'){
    if(entry.status!=='pending')return reject(409,'Case not pending');
    await writeOne(client,`UPDATE public.basubasa_copyright_cases SET status='reviewing',
      reviewed_at=clock_timestamp(),reviewed_by_account_id=$2 WHERE id=$1`,[caseId,req.moderator.accountId]);
   }else{
    if(entry.status!=='reviewing')return reject(409,'Case not under review');
    if(entry.reviewed_by_account_id!==req.moderator.accountId)return reject(403,'Case assigned to another reviewer');
    if(action==='remove'){
     const config=types[entry.target_type];
     if(!config)return reject(409,'Invalid content target');
     const original=await client.query(`SELECT id,account_id,deleted_at,${config.media.join(',')}
       FROM ${config.table} WHERE id=$1 FOR UPDATE`,[entry.target_id]);
     if(!original.rowCount||original.rows[0].deleted_at!==null)return reject(409,'Content already unavailable');
     if(original.rows[0].account_id!==entry.owner_account_id)return reject(409,'Content ownership changed');
     const mediaIds=config.media.map(k=>original.rows[0][k]).filter(Boolean);
     if((mediaIds[0]??null)!==entry.media_id || (mediaIds[1]??null)!==entry.secondary_media_id)
        return reject(409,'Content media changed since notice submission');
     // Legacy /media/ Nginx aliases bypass content-level DB authorization.
     // Refuse to call this a completed takedown for such assets until
     // their public delivery is explicitly disabled outside this route.
     if(mediaIds.length){
       const local=await client.query(`SELECT id FROM public.media_assets
         WHERE id=ANY($1::uuid[]) AND storage_provider<>'r2' LIMIT 1`,[mediaIds]);
       if(local.rowCount)return reject(409,'Legacy local media requires manual delivery revocation');
     }
     await writeOne(client,`UPDATE ${config.table} SET deleted_at=clock_timestamp()
       WHERE id=$1 AND deleted_at IS NULL`,[entry.target_id]);
     const notifyCol=entry.target_type==='post'?'post_id':'reel_id';
     await client.query(`DELETE FROM public.notifications WHERE ${notifyCol}=$1`,[entry.target_id]);
    }
    await writeOne(client,`UPDATE public.basubasa_copyright_cases SET
      status=$2,decision_note=$3,closed_at=clock_timestamp()
      WHERE id=$1`,[caseId,action==='dismiss'?'dismissed':'removed',note]);
   }
   // Record a copyright strike against the content owner when content is removed.
   // The strike count is tracked in basubasa_copyright_strikes and may
   // automatically suspend monetization if the limit is reached.
   if(action==='remove'){
     await recordCopyrightStrikeInTransaction(client,entry.owner_account_id,caseId);
   }
   await writeOne(client,`INSERT INTO public.basubasa_copyright_events
     (case_id,actor_account_id,action,note) VALUES($1,$2,$3,$4)`,
     [caseId,req.moderator.accountId,action,note]);
   return {json:{success:true,caseId,status:action==='claim'?'reviewing':action==='dismiss'?'dismissed':'removed',
    ...(action==='remove'?{appealEligible:true}:{} )}};
  },true);return result(res,out);
 }catch(e){return backoff(res,e,'moderator action');}
});
mod.get('/appeals',async(req,res)=>{
 const status=typeof req.query.status==='string'?req.query.status:'pending';
 if(!['pending','rejected','escalated','all'].includes(status))return reply(res,400,'Invalid status');
 try{
  const r=await pool.query(`SELECT a.id,a.case_id AS "caseId",a.appellant_account_id AS "appellantAccountId",
    a.statement,a.status,a.created_at AS "createdAt",
    a.decided_at AS "decidedAt",c.target_type AS "targetType",c.target_id AS "targetId"
    FROM public.basubasa_copyright_appeals a
    JOIN public.basubasa_copyright_cases c ON c.id=a.case_id
    WHERE ($1='all' OR a.status=$1) ORDER BY a.created_at DESC,a.id DESC LIMIT 30`,[status]);
  return res.json({success:true,appeals:r.rows});
 }catch(e){return backoff(res,e,'moderator appeals list');}
});
mod.post('/appeals/:appealId/:action',async(req,res)=>{
 const {appealId,action}=req.params;
 if(!UUID.test(appealId||'')||!['reject','escalate'].includes(action))return reply(res,404,'Action not found');
 const note=validateNote(req.body);
 if(!note)return reply(res,400,'A reasoned decision note is required');
 try{
  const tx=(fn,isMod=false)=>runTx(req,fn,isMod);
  const out=await tx(async client=>{
   const r=await client.query(`SELECT a.id,a.case_id,a.status,c.owner_account_id,
     c.claimant_account_id,c.reviewed_by_account_id
     FROM public.basubasa_copyright_appeals a
     JOIN public.basubasa_copyright_cases c ON c.id=a.case_id
     WHERE a.id=$1 FOR UPDATE OF a`,[appealId]);
   if(!r.rowCount)return reject(404,'Appeal not found');
   const appeal=r.rows[0];
   if([appeal.owner_account_id,appeal.claimant_account_id,appeal.reviewed_by_account_id]
        .includes(req.moderator.accountId))return reject(403,'Conflicted reviewer cannot decide this appeal');
   if(appeal.status!=='pending')return reject(409,'Appeal already reviewed');
   const status=action==='reject'?'rejected':'escalated';
   await writeOne(client,`UPDATE public.basubasa_copyright_appeals SET status=$2,
      decided_by_account_id=$3,decision_note=$4,decided_at=clock_timestamp() WHERE id=$1`,
      [appealId,status,req.moderator.accountId,note]);
   await writeOne(client,`INSERT INTO public.basubasa_copyright_events
      (case_id,appeal_id,actor_account_id,action,note)
      VALUES($1,$2,$3,$4,$5)`,[appeal.case_id,appealId,req.moderator.accountId,
       action==='reject'?'appeal_rejected':'appeal_escalated',note]);
   return {json:{success:true,appealId,status,contentRestored:false}};
  },true);return result(res,out);
 }catch(e){return backoff(res,e,'appeal decision');}
});
module.exports=router;
