'use strict';
const {logError:logFailureSafely}=require('../services/safeErrorLog');

const express = require('express');
const pool = require('../db');
const requireAuth = require('../middleware/auth');
const requireModerator = require('../middleware/requireModerator');
const { UUID, visibleStory, visibleHighlightStory } = require('../services/storyAccess');
const rightsReviewTransaction = require('../services/rightsReviewTransaction');
const { authorize: authorizeAccount } = require('../services/accountWriterTransaction');
const { assertModerationActorInTransaction } = require('../services/moderationActorTransactionGuard');
const { admitStoryReportEvidence } = require('../services/storyReportEvidenceAdmission');
const router = express.Router();
const errors = (res, code, error) => res.status(code).json({ success:false, error });
const validNote = s => typeof s === 'string' && s.trim().length >= 1 && s.trim().length <= 2000;
const enabled = (req,res,next) => {
  res.set({'Cache-Control':'private, no-store','Vary':'Authorization','X-Content-Type-Options':'nosniff'});
  if(process.env.BASUBASA_STORIES_ENABLED !== '1' || process.env.BASUBASA_STORY_REPORTS_ENABLED !== '1')
    return errors(res,404,'API endpoint not found');
  next();
};

// Mount with prefix /api/reports/stories.
const publicRouter = express.Router();
publicRouter.use(enabled,requireAuth);
publicRouter.post('/', async(req,res) => {
  if(!req.body || typeof req.body !== 'object' || Array.isArray(req.body) ||
     Object.keys(req.body).some(k => !['storyId','highlightId','reason','details'].includes(k)))
    return errors(res,400,'Invalid report body');
  const {storyId,highlightId=null,reason,details=null}=req.body;
  if(!UUID.test(storyId||'') || (highlightId!==null && !UUID.test(highlightId)) ||
     typeof reason!=='string' || !reason.trim() || reason.trim().length>40 ||
     (details!==null && (typeof details!=='string' || details.length>2000)))
    return errors(res,400,'Invalid Story report');
  if(req.user.accountType !== 'normal') return errors(res,403,'Normal account required');
  try {
    const target = highlightId
      ? await visibleHighlightStory(highlightId,storyId,req.user.id)
      : await visibleStory(storyId,req.user.id);
    if(!target) return errors(res,404,'Story not found');
    if(target.account_id===req.user.id) return errors(res,403,'Cannot report your own Story');
    const outcome = await rightsReviewTransaction(pool, async client => {
      // Lock the real reporter session in the same transaction as evidence admission.
      const revalidate = await authorizeAccount(client,[req.user.id],{
        user:req.user,accountType:'normal'
      });
      // Per-reporter lock makes the rolling daily cap robust under concurrency.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text,7212))',[req.user.id]);
      const count=await client.query(`SELECT count(*)::int AS n FROM public.basubasa_story_reports
        WHERE reporter_account_id=$1 AND created_at>clock_timestamp()-interval '24 hours'`,[req.user.id]);
      if(count.rows[0].n>=25) return {abort:true,status:429,error:'Report limit reached'};

      // Lock media before INSERT and before the AFTER INSERT evidence-hold
      // trigger attempts its own FOR UPDATE; otherwise stale preflight checks
      // could race cleanup, or shared locks could deadlock on upgrade.
      const admission=await admitStoryReportEvidence(client,storyId);
      if(!admission.allowed) return {abort:true,status:409,error:'Story no longer available for reporting'};

      // Preflight visibility is not sufficient: re-evaluate the canonical
      // Story/Highlight visibility policy inside the same transaction after
      // locking media and Story, and before creating the evidence hold.
      // The transaction-local result must match the locked attachment/owner.
      const currentTarget = highlightId
        ? await visibleHighlightStory(highlightId,storyId,req.user.id,client)
        : await visibleStory(storyId,req.user.id,client);
      if(!currentTarget || currentTarget.account_id!==admission.ownerId ||
         currentTarget.media_id!==admission.mediaId ||
         currentTarget.account_id===req.user.id)
        return {abort:true,status:404,error:'Story not found'};

      const rows=await client.query(`INSERT INTO public.basubasa_story_reports
        (reporter_account_id,story_id,story_id_snapshot,media_id,owner_account_id,highlight_id,reason,details)
        SELECT $1,s.id,s.id,s.media_id,s.account_id,$3,$4,$5
          FROM public.stories s JOIN public.media_assets m ON m.id=s.media_id
         WHERE s.id=$2 AND s.deleted_at IS NULL AND m.deleted_at IS NULL
           AND m.status='ready' AND s.account_id<>$1
           AND s.media_id=$6 AND s.account_id=$7
           AND ($3::uuid IS NOT NULL OR s.expires_at>clock_timestamp())
           AND ($3::uuid IS NULL OR EXISTS (
             SELECT 1 FROM public.story_highlight_items shi JOIN public.story_highlights h
               ON h.id=shi.highlight_id WHERE shi.story_id=s.id AND h.id=$3
                 AND h.deleted_at IS NULL AND h.account_id=s.account_id))
        RETURNING id,story_id_snapshot,highlight_id,status,created_at`,
        [req.user.id,storyId,highlightId,reason.trim().toLowerCase(),details?.trim()||null,
          admission.mediaId,admission.ownerId]);
      if(rows.rowCount!==1) return {abort:true,status:404,error:'Story not found'};
      await revalidate();
      return {abort:false,report:rows.rows[0]};
    },'abort');
    if(outcome.abort) return errors(res,outcome.status,outcome.error);
    const r=outcome.report;
    return res.status(201).json({success:true,report:{id:r.id,storyId:r.story_id_snapshot,
      highlightId:r.highlight_id,status:r.status,createdAt:r.created_at}});
  }catch(e){
    if(e.code==='SOCIAL_AUTHORIZATION_DENIED')return errors(res,401,'Session no longer valid');
    if(e.code==='23505')return errors(res,409,'You already reported this Story');
    if(e.code==='23514')return errors(res,409,'Story no longer available for reporting');
    logFailureSafely('api.route','Story report:',e.code||e.name);
    return errors(res,503,'Story reports temporarily unavailable');
  }
});

// Mount with prefix /api/moderation/story-reports.
const moderatorRouter=express.Router();
moderatorRouter.use(enabled,requireAuth,requireModerator);

// Internal late-intake candidate. This is NOT a public expired-Story report
// route or child-safety escalation path. It is disabled independently of Story/report flags and requires the
// separately accepted Story-hold SQL/ACL protocol. NEVER enable until PG18
// trigger ordering, provenance, effective role privileges and preservation
// uncertainty have passed integrated acceptance.
moderatorRouter.post('/late-intake',async(req,res)=>{
  if(process.env.BASUBASA_TRUSTED_LATE_STORY_INTAKE_ENABLED!=='1')
    return errors(res,404,'API endpoint not found');
  const body=req.body;
  if(!body || typeof body!=='object' || Array.isArray(body) ||
     Object.keys(body).some(k=>!['storyId','reason','details'].includes(k)) ||
     !UUID.test(body.storyId||'') ||
     body.reason!=='illegal_content' ||
     !validNote(body.details))
    return errors(res,400,'Invalid late incident');
  const actor=req.moderator?.accountId;
  if(!UUID.test(actor||'') || actor!==req.user?.id)
    return errors(res,403,'Authorized moderator required');
  try {
    const outcome=await rightsReviewTransaction(pool,async client=>{
      // Transaction-bound actual session and moderator-privilege verification.
      await assertModerationActorInTransaction(client,req,false);
      // Avoid concurrent duplicate privileged intake for the same Story.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text,7213))',[body.storyId]);
      // The existing Story row is the ONLY accepted identity source. A deleted
      // database row cannot be reconstructed from untrusted client-supplied IDs.
      const discovery=await client.query(`SELECT id,media_id FROM public.stories
        WHERE id=$1`,[body.storyId]);
      if(discovery.rowCount!==1 || !UUID.test(discovery.rows[0]?.media_id||''))
        return {abort:true,status:404,error:'Verifiable Story not found'};
      // This is deliberately NOT a normal public admission. The independently
      // reviewed DB trigger must serialize against deletion seals and either
      // create a valid hold or mark preservation_unconfirmed truthfully.
      const story=await client.query(`SELECT s.id,s.account_id,s.media_id,s.deleted_at,
          (s.expires_at<=clock_timestamp()) AS expired,
          m.id AS verified_media_id
        FROM public.stories s JOIN public.media_assets m ON m.id=s.media_id
        WHERE s.id=$1 AND s.media_id=$2 FOR SHARE OF s`,
        [body.storyId,discovery.rows[0].media_id]);
      if(story.rowCount!==1 ||
         story.rows[0].media_id!==discovery.rows[0].media_id ||
         story.rows[0].verified_media_id!==story.rows[0].media_id ||
         !UUID.test(story.rows[0].account_id||''))
        return {abort:true,status:404,error:'Verifiable Story not found'};
      const target=story.rows[0];
      if(target.account_id===actor)
        return {abort:true,status:403,error:'Cannot review own Story'};
      if(!Object.hasOwn(target,'deleted_at') || typeof target.expired!=='boolean')
        return {abort:true,status:503,error:'Unverifiable late-Story state'};
      if(target.deleted_at===null && target.expired!==true)
        return {abort:true,status:409,error:'Story is not a late incident'};
      const prior=await client.query(`SELECT id FROM public.basubasa_story_reports
        WHERE story_id_snapshot=$1 AND reason=$2 AND reporter_account_id IS NULL
          AND status IN ('pending','reviewing') LIMIT 1 FOR UPDATE`,
        [body.storyId,body.reason]);
      if(prior.rowCount!==0)
        return {abort:true,status:409,error:'An active trusted incident exists'};
      // The RETURNING preservation_unconfirmed column intentionally requires
      // the unapproved evidence-hold migration. Missing column, trigger, hold
      // or permission fails the transaction closed; NEVER fabricate a receipt.
      const created=await client.query(`INSERT INTO public.basubasa_story_reports
        (reporter_account_id,story_id,story_id_snapshot,media_id,owner_account_id,
         reason,details,status,reviewed_by_account_id,reviewed_at)
        VALUES (NULL,$1,$1,$2,$3,$4,$5,'reviewing',$6,clock_timestamp())
        RETURNING id,status,preservation_unconfirmed`,
        [body.storyId,target.media_id,target.account_id,body.reason,body.details.trim(),actor]);
      if(created.rowCount!==1 || !UUID.test(created.rows[0]?.id||'') ||
         created.rows[0].status!=='reviewing' ||
         typeof created.rows[0].preservation_unconfirmed!=='boolean')
        throw new Error('Trusted late incident had no durable preservation status');
      // AFTER INSERT hold triggers may update the stored row. INSERT RETURNING
      // does not prove that later update's value; read the final receipt in this TX.
      const receipt=await client.query(`SELECT id,status,preservation_unconfirmed
        FROM public.basubasa_story_reports WHERE id=$1 FOR SHARE`,[created.rows[0].id]);
      if(receipt.rowCount!==1 || receipt.rows[0]?.id!==created.rows[0].id ||
         receipt.rows[0]?.status!=='reviewing' || typeof receipt.rows[0]?.preservation_unconfirmed!=='boolean')
        throw new Error('Final Story preservation status unavailable');
      const audit=await client.query(`INSERT INTO public.basubasa_story_report_events
        (report_id,moderator_account_id,action,note)
        VALUES ($1,$2,'claim',$3)`,
        [created.rows[0].id,actor,'Trusted late incident intake']);
      if(audit.rowCount!==1)throw new Error('Trusted late Story audit was not persisted');
      await assertModerationActorInTransaction(client,req,false);
      return {abort:false,report:{id:created.rows[0].id,
        status:created.rows[0].status,
        preservationUnconfirmed:receipt.rows[0].preservation_unconfirmed,
        physicalPreservationVerified:false}};
    },'abort');
    if(outcome.abort)return errors(res,outcome.status,outcome.error);
    return res.status(201).json({success:true,report:outcome.report});
  }catch(e){
    // No storage fallback, no trust in caller-supplied media, no false success.
    logFailureSafely('api.route','Trusted late Story intake:',e.code||e.name);
    return errors(res,503,'Late incident intake unavailable');
  }
});

moderatorRouter.get('/',async(req,res)=>{
  const status=typeof req.query.status==='string'?req.query.status:'pending';
  if(!['pending','reviewing','dismissed','resolved','all'].includes(status))return errors(res,400,'Invalid status');
  const limit=Number(req.query.limit||20);
  if(!Number.isInteger(limit)||limit<1||limit>50)return errors(res,400,'Invalid limit');
  try{
    // This list can expose sensitive reports; a middleware-only role check is
    // not enough if a moderator is suspended or the session expires in flight.
    const outcome=await rightsReviewTransaction(pool,async client=>{
      await assertModerationActorInTransaction(client,req,false);
      const r=await client.query(`SELECT id,story_id_snapshot AS "storyId",highlight_id AS "highlightId",
        media_id AS "mediaId",owner_account_id AS "ownerAccountId",reason,details,status,
        reviewed_by_account_id AS "reviewedByAccountId",created_at AS "createdAt",closed_at AS "closedAt"
        FROM public.basubasa_story_reports WHERE ($1='all' OR status=$1)
        ORDER BY created_at DESC,id DESC LIMIT $2`,[status,limit]);
      await assertModerationActorInTransaction(client,req,false);
      return {abort:false,rows:r.rows};
    },'abort');
    return res.json({success:true,reports:outcome.rows});
  }catch(e){logFailureSafely('api.route','Story report listing:',e.code||e.name);return errors(res,503,'Reports temporarily unavailable');}
});

moderatorRouter.post('/:reportId/:action',async(req,res)=>{
  const {reportId,action}=req.params;
  if(!UUID.test(reportId) || !['claim','dismiss','remove'].includes(action))return errors(res,404,'Action not found');
  const note=req.body?.note;
  if(action!=='claim' && !validNote(note))return errors(res,400,'Moderation note required (max 2000 characters)');
  try {
    const outcome=await rightsReviewTransaction(pool,async client=>{
    // Lock the real moderator account and session in this transaction.
    // The guard uses the installed restricted-role database lock functions.
    await assertModerationActorInTransaction(client,req,false);
    const r=await client.query('SELECT * FROM public.basubasa_story_reports WHERE id=$1 FOR UPDATE',[reportId]);
    if(!r.rowCount){return {abort:true,status:404,error:'Report not found'};}
    const report=r.rows[0];
    if(report.owner_account_id===req.moderator.accountId){return {abort:true,status:403,error:'Cannot review own Story'};}
    if(action==='claim'){
      if(report.status!=='pending'){return {abort:true,status:409,error:'Report is not pending'};}
      await client.query(`UPDATE public.basubasa_story_reports
        SET status='reviewing',reviewed_by_account_id=$2,reviewed_at=clock_timestamp()
        WHERE id=$1`,[reportId,req.moderator.accountId]);
    } else {
      if(report.status!=='reviewing'){return {abort:true,status:409,error:'Report is not reviewing'};}
      if(report.reviewed_by_account_id!==req.moderator.accountId){return {abort:true,status:403,error:'Another moderator owns this report'};}
      if(action==='remove'){
        const target=await client.query(`SELECT id,media_id,deleted_at FROM public.stories
          WHERE id=$1 FOR UPDATE`,[report.story_id_snapshot]);
        if(!target.rowCount || target.rows[0].deleted_at!==null ||
           target.rows[0].media_id!==report.media_id){
          return {abort:true,status:409,error:'Story already unavailable'};
        }
        await client.query('UPDATE public.stories SET deleted_at=clock_timestamp() WHERE id=$1',
          [report.story_id_snapshot]);
        // Removing Story is also effective for all attached Highlights: all
        // access paths reject stories.deleted_at IS NOT NULL.
      }
      await client.query(`UPDATE public.basubasa_story_reports
        SET status=$2,note=$3,action_taken=$4,closed_at=clock_timestamp() WHERE id=$1`,
        [reportId,action==='dismiss'?'dismissed':'resolved',note.trim(),action==='dismiss'?'none':'story_removed']);
    }
    await client.query(`INSERT INTO public.basubasa_story_report_events
      (report_id,moderator_account_id,action,note) VALUES ($1,$2,$3,$4)`,
      [reportId,req.moderator.accountId,action,action==='claim'?null:note.trim()]);
    // Recheck wall-clock session expiration and authorization immediately
    // before COMMIT while the account/session share locks are still held.
    await assertModerationActorInTransaction(client,req,false);
    return {abort:false,status:action==='claim'?'reviewing':action==='dismiss'?'dismissed':'resolved'};
    },'abort');
    if(outcome.abort)return errors(res,outcome.status,outcome.error);
    return res.json({success:true,reportId,status:outcome.status});
  }catch(e){
    logFailureSafely('api.route','Story report moderation:',e.code||e.name);
    return errors(res,503,'Moderation temporarily unavailable');
  }
});

module.exports={ publicRouter, moderatorRouter };
