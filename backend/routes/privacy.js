'use strict';
const {logError:logFailureSafely}=require('../services/safeErrorLog');

const express=require('express');
const pool=require('../db');
const accountWriterTransaction=require('../services/accountWriterTransaction');
const requireAuth=require('../middleware/auth');
const requireAdmin=require('../middleware/requireAdmin');
const {AdminMutationAuthorizationError}=require('../services/adminMutationAuthorization');
const router=express.Router();

// All responses are private and uncacheable.
router.use((req,res,next)=>{
  res.set({'Cache-Control':'private, no-store','Vary':'Authorization','X-Content-Type-Options':'nosniff'});
  next();
});

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const validId=v=>typeof v==='string'&&UUID.test(v);
const reply=(res,code,error)=>res.status(code).json({success:false,error});

// Illegal-content decisions must not claim a removal without changing the
// canonical content row. This intentionally implements the same soft-delete
// and notification cleanup as /api/moderation/reports/:id/remove-content.
// Physical media revocation and evidence lifecycle require separate acceptance.
const REMOVABLE_ILLEGAL_TARGETS=Object.freeze({
  post:Object.freeze({table:'posts',notificationColumn:'post_id'}),
  comment:Object.freeze({table:'comments',notificationColumn:'comment_id'}),
  reel:Object.freeze({table:'reels',notificationColumn:'reel_id'}),
  reel_comment:Object.freeze({table:'reel_comments',notificationColumn:'reel_comment_id'})
});
// B-1: notice target state at intake. 'live' | 'removed' | null (no such content). Fixed SQL per type only.
// Removed-but-identifiable content is accepted (lawful notices about removed content are never silently rejected).
const NOTICE_TARGET_STATE_SQL=Object.freeze({
  post:`SELECT (deleted_at IS NOT NULL OR erased_at IS NOT NULL OR (expires_at IS NOT NULL AND expires_at<=clock_timestamp())) AS removed FROM public.posts WHERE id=$1`,
  comment:`SELECT (deleted_at IS NOT NULL OR erased_at IS NOT NULL OR erasure_hidden_at IS NOT NULL) AS removed FROM public.comments WHERE id=$1`,
  reel:`SELECT (deleted_at IS NOT NULL OR erased_at IS NOT NULL) AS removed FROM public.reels WHERE id=$1`,
  reel_comment:`SELECT (deleted_at IS NOT NULL OR erased_at IS NOT NULL OR erasure_hidden_at IS NOT NULL) AS removed FROM public.reel_comments WHERE id=$1`,
  story:`SELECT (deleted_at IS NOT NULL OR (expires_at IS NOT NULL AND expires_at<=clock_timestamp())) AS removed FROM public.stories WHERE id=$1`,
  profile:`SELECT (status<>'active') AS removed FROM public.accounts WHERE id=$1`
});
async function noticeTargetState(db,targetType,targetId){
  const sql=Object.hasOwn(NOTICE_TARGET_STATE_SQL,targetType)?NOTICE_TARGET_STATE_SQL[targetType]:null;
  if(!sql)return null;
  const r=await db.query(sql,[targetId]);
  if(r.rowCount!==1)return null;
  return r.rows[0].removed===true?'removed':'live';
}
// B-1: append-only decision history, always written inside the same transaction as the decision itself.
async function recordNoticeEvent(client,{noticeId,event,fromStatus,toStatus,actorId,detail}){
  const r=await client.query(
    `INSERT INTO public.basubasa_legal_notice_events (notice_id,event,from_status,to_status,actor_account_id,detail)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb)`,
    [noticeId,event,fromStatus??null,toStatus??null,actorId??null,JSON.stringify(detail||{})]);
  if(r.rowCount!==1)throw new Error('LEGAL_NOTICE_EVENT_NOT_RECORDED');
}
async function restrictIllegalReportTarget(client,report){
  const config=Object.hasOwn(REMOVABLE_ILLEGAL_TARGETS,report.target_type)
    ?REMOVABLE_ILLEGAL_TARGETS[report.target_type]:null;
  if(!config)throw new AdminMutationAuthorizationError(409,'Target requires a separate removal workflow');
  // Only fixed identifiers above enter SQL. Never interpolate request values.
  const target=await client.query(
    `SELECT id,account_id,deleted_at FROM public.${config.table} WHERE id=$1 FOR UPDATE`,
    [report.target_id]);
  if(target.rowCount!==1||!target.rows[0])
    throw new AdminMutationAuthorizationError(404,'Reported content not found');
  if(target.rows[0].deleted_at!==null)
    throw new AdminMutationAuthorizationError(409,'Reported content is already removed');
  const removed=await client.query(
    `UPDATE public.${config.table} SET deleted_at=clock_timestamp()
     WHERE id=$1 AND deleted_at IS NULL`,[report.target_id]);
  if(removed.rowCount!==1)
    throw new AdminMutationAuthorizationError(409,'Reported content changed during removal');
  await client.query(
    `DELETE FROM public.notifications WHERE ${config.notificationColumn}=$1`,
    [report.target_id]);
  return {accountId:target.rows[0].account_id??null};
}
async function legalReportTargetOwner(client,report){
  const config=Object.hasOwn(REMOVABLE_ILLEGAL_TARGETS,report.target_type)
    ?REMOVABLE_ILLEGAL_TARGETS[report.target_type]:null;
  // No speculative cross-table COALESCE that might attribute a decision to
  // an unrelated account if UUIDs happen to overlap across target tables.
  if(!config)return null;
  const r=await client.query(
    `SELECT account_id FROM public.${config.table} WHERE id=$1`,[report.target_id]);
  return r.rowCount===1?r.rows[0]?.account_id??null:null;
}

// ============================================================================
// USER-FACING: Data Subject Requests (GDPR Art 15-21)
// ============================================================================

// Submit a data subject request
// POST /api/privacy/data-requests
router.post('/data-requests',requireAuth,async(req,res)=>{
  const validTypes=new Set(['access','portability','rectification','erasure','restriction','objection']);
  const {requestType,scopeDescription}=req.body||{};

  if(!validTypes.has(requestType)){
    return reply(res,400,'Invalid request type. Must be: access, portability, rectification, erasure, restriction, or objection');
  }
  if(scopeDescription!==undefined&&(typeof scopeDescription!=='string'||scopeDescription.length>2000)){
    return reply(res,400,'Scope description must be a string under 2000 characters');
  }

  // Rate limit: max 3 pending requests per account
  try{
    const result=await accountWriterTransaction(pool,[req.user.id],async client=>{
    const pending=await client.query(
      `SELECT COUNT(*)::int AS n FROM public.basubasa_data_subject_requests
       WHERE account_id=$1 AND status IN ('pending','processing')`,[req.user.id]);
    if(pending.rowCount!==1 || !Number.isSafeInteger(pending.rows[0]?.n) || pending.rows[0].n<0)throw Error('Request quota unavailable');
    if(pending.rows[0].n>=3){
      throw Object.assign(new Error('Request quota reached'),{code:'DSR_REQUEST_QUOTA'});
    }

    const inserted=await client.query(
      `INSERT INTO public.basubasa_data_subject_requests
       (account_id,request_type,scope_description)
       VALUES ($1,$2,$3)
       RETURNING id,request_type,status,deadline_at,created_at`,
      [req.user.id,requestType,scopeDescription?scopeDescription.trim():null]);
    if(inserted.rowCount!==1 || !inserted.rows[0])throw Error('Request receipt unavailable');
    return inserted;
    },{user:req.user,allowRestricted:true});

    const row=result.rows[0];
    return res.status(201).json({success:true,request:{
      id:row.id,requestType:row.request_type,status:row.status,
      deadlineAt:row.deadline_at,createdAt:row.created_at,
      notice:'Your request has been received. We will respond within 30 days as required by applicable law.'
    }});
  }catch(e){
    if(e.code==='DSR_REQUEST_QUOTA')return reply(res,429,'Maximum pending data requests reached. Please wait for existing requests to be processed.');
    if(e.code==='SOCIAL_AUTHORIZATION_DENIED')return reply(res,401,'Authorization expired');
    logFailureSafely('api.route','Data subject request error:',e.code||'error');
    return reply(res,500,'Could not submit data request');
  }
});

// List my data subject requests
// GET /api/privacy/data-requests
router.get('/data-requests',requireAuth,async(req,res)=>{
  try{
    const r=await pool.query(
      `SELECT id,request_type AS "requestType",status,scope_description AS "scopeDescription",
       deadline_at AS "deadlineAt",
       processed_at AS "processedAt",created_at AS "createdAt"
       FROM public.basubasa_data_subject_requests
       WHERE account_id=$1 ORDER BY created_at DESC LIMIT 50`,[req.user.id]);
    return res.json({success:true,requests:r.rows});
  }catch(e){
    logFailureSafely('api.route','List data requests error:',e.code||'error');
    return reply(res,500,'Could not load data requests');
  }
});

// Authenticated download of a private, encrypted, account-bound export.
// No raw storage references, object keys, or reusable signed URLs are exposed.
// Until the separate trusted export worker is accepted, no new artifact can
// be made ready through this public endpoint.
router.get('/data-requests/:requestId/export',requireAuth,async(req,res)=>{
  if(!validId(req.params.requestId))return reply(res,400,'Invalid request ID');
  try{
    const {fetchDsrExport}=require('../services/dsrExportDelivery');
    const plaintext=await fetchDsrExport({pool,user:req.user,requestId:req.params.requestId});
    res.set({'Content-Type':'application/json; charset=utf-8',
      'Content-Disposition':`attachment; filename="basubasa-export-${req.params.requestId}.json"`,
      'Content-Length':String(plaintext.length), 'X-Content-Type-Options':'nosniff',
      'Cache-Control':'private, no-store'});
    return res.status(200).end(plaintext);
  }catch(e){
    if(e.name==='DsrExportError'&&[400,401,403,409].includes(e.status))
      return reply(res,e.status,e.message);
    logFailureSafely('api.route','DSR export delivery failed:',e.code||'error');
    return reply(res,503,'Export unavailable');
  }
});

// ============================================================================
// USER-FACING: Consent Management
// ============================================================================

// Get current consent status
// GET /api/privacy/consents
router.get('/consents',requireAuth,async(req,res)=>{
  try{
    // Get the latest consent action per purpose
    const r=await pool.query(
      `SELECT DISTINCT ON (consent_purpose) consent_purpose AS purpose,
       consent_version AS version, action, created_at AS "updatedAt"
       FROM public.basubasa_consent_records
       WHERE account_id=$1
       ORDER BY consent_purpose, created_at DESC`,[req.user.id]);
    return res.json({success:true,consents:r.rows});
  }catch(e){
    logFailureSafely('api.route','Consent list error:',e.code||'error');
    return reply(res,500,'Could not load consent status');
  }
});

// Grant or withdraw consent
// POST /api/privacy/consents
router.post('/consents',requireAuth,async(req,res)=>{
  const {purpose,action,version}=req.body||{};
  const validPurposes=new Set([
    'terms_of_service','data_processing','marketing_email',
    'analytics','third_party_sharing','push_notifications'
  ]);
  if(!validPurposes.has(purpose))return reply(res,400,'Invalid consent purpose');
  if(!['granted','withdrawn'].includes(action))return reply(res,400,'Action must be granted or withdrawn');
  if(typeof version!=='string'||!version.trim()||version.length>30)return reply(res,400,'Version identifier required');

  // terms_of_service consent cannot be withdrawn while account is active
  // (they must delete their account instead)
  if(purpose==='terms_of_service'&&action==='withdrawn'){
    return reply(res,409,'Terms of service consent cannot be withdrawn. Use account deletion to remove your data.');
  }

  try{
    // Express applies the configured trusted-proxy policy; raw forwarded
    // headers supplied by a client are not evidence of its network address.
    const ip=req.ip||req.socket?.remoteAddress||null;
    const uaRaw=req.headers['user-agent']||'';
    const crypto=require('crypto');
    const uaHash=uaRaw?crypto.createHash('sha256').update(uaRaw).digest('hex'):null;

    await accountWriterTransaction(pool,[req.user.id],async client=>{
    const receipt=await client.query(
      `INSERT INTO public.basubasa_consent_records
       (account_id,consent_purpose,consent_version,action,method,ip_address,user_agent_hash)
       VALUES ($1,$2,$3,$4,'settings_toggle',$5,$6)`,
      [req.user.id,purpose,version.trim(),action,ip,uaHash]);
    if(receipt.rowCount!==1)throw Error('Consent receipt unavailable');
    },{user:req.user,allowRestricted:true});

    return res.json({success:true,purpose,action,version:version.trim(),
      notice:action==='withdrawn'?'Your consent withdrawal has been recorded. Processing changes may take up to 72 hours.':'Consent recorded.'});
  }catch(e){
    if(e.code==='SOCIAL_AUTHORIZATION_DENIED')return reply(res,401,'Authorization expired');
    logFailureSafely('api.route','Consent update error:',e.code||'error');
    return reply(res,500,'Could not update consent');
  }
});

// ============================================================================
// USER-FACING: Moderation Transparency (DSA Art 17)
// ============================================================================

// View moderation decisions affecting my account
// GET /api/privacy/moderation-decisions
router.get('/moderation-decisions',requireAuth,async(req,res)=>{
  try{
    const r=await pool.query(
      `SELECT id,decision_type AS "decisionType",legal_basis AS "legalBasis",
       explanation,affected_content_type AS "contentType",
       affected_content_id AS "contentId",
       automated_detection AS "automatedDetection",
       appeal_available AS "appealAvailable",
       appeal_deadline_at AS "appealDeadline",
       appeal_submitted AS "appealSubmitted",
       decided_at AS "decidedAt",created_at AS "createdAt"
       FROM public.basubasa_moderation_transparency
       WHERE affected_account_id=$1
       ORDER BY created_at DESC LIMIT 50`,[req.user.id]);
    return res.json({success:true,decisions:r.rows});
  }catch(e){
    logFailureSafely('api.route','Transparency list error:',e.code||'error');
    return reply(res,500,'Could not load moderation decisions');
  }
});

// ============================================================================
// USER-FACING: Illegal Content Reporting (DSA Art 16)
// ============================================================================

// Report illegal content (can be used by non-authenticated users too)
// POST /api/privacy/illegal-content-reports
// optionalAuth populates req.user when a valid token is present but does
// not reject unauthenticated requests (DSA Art 16 requires public access).
const optionalAuth=require('../middleware/optionalAuth');
// T-1: anonymous notices need human verification; signed-in members already passed it at sign-up.
router.post('/illegal-content-reports',optionalAuth,require('../services/turnstile').requireTurnstile('notice',{when:req=>!(req.user&&req.user.id)}),async(req,res)=>{
  const {targetType,targetId,illegalityCategory,explanation,legalReference,
    reporterEmail,reporterName}=req.body||{};
  const validTargets=new Set(['post','comment','reel','reel_comment','story','profile']);
  const validCategories=new Set([
    'child_exploitation','terrorism','hate_speech','fraud',
    'counterfeit','privacy_violation','defamation',
    'intellectual_property','other_illegal'
  ]);

  if(!validTargets.has(targetType))return reply(res,400,'Invalid target type');
  if(!validId(targetId))return reply(res,400,'Invalid target ID');
  if(!validCategories.has(illegalityCategory))return reply(res,400,'Invalid illegality category');
  if(typeof explanation!=='string'||explanation.trim().length<20||explanation.length>4000){
    return reply(res,400,'Explanation must be between 20 and 4000 characters');
  }
  if(legalReference!==undefined&&(typeof legalReference!=='string'||legalReference.length>500)){
    return reply(res,400,'Legal reference too long');
  }
  if(reporterEmail!==undefined&&(typeof reporterEmail!=='string'||reporterEmail.length>320)){
    return reply(res,400,'Invalid reporter email');
  }
  if(reporterName!==undefined&&(typeof reporterName!=='string'||reporterName.length>200)){
    return reply(res,400,'Invalid reporter name');
  }
  // PL-1: an email, when given, must look like one (it is only used to update the notifier).
  if(typeof reporterEmail==='string'&&reporterEmail.trim()&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(reporterEmail.trim())){
    return reply(res,400,'Invalid reporter email');
  }
  // PL-1 / DSA Art. 16(2)(c): no notifier identity is required or kept for child sexual abuse notices.
  const keepIdentity=illegalityCategory!=='child_exploitation';

  // Determine authenticated user if present
  let reporterAccountId=null;
  if(req.user&&req.user.id)reporterAccountId=req.user.id;

  try{
    const insert=async client=>{
    const targetState=await noticeTargetState(client,targetType,targetId);
    if(!targetState){
      const e=new Error('NOTICE_TARGET_NOT_FOUND');e.code='NOTICE_TARGET_NOT_FOUND';throw e;
    }
    // R-1 (REVIEW ONLY): duplicate suppression. The same notifier scope (this account, or anonymous) re-sending the
    // same notice (same target + category + explanation, whitespace/case-insensitive) while an earlier one is still
    // open and less than an hour old gets the earlier receipt instead of a new queue entry and operator alert. A notice
    // with different wording, a different category, or from another account is always recorded. Nothing about
    // content changes here: notices only ever take effect through an authorised admin review.
    // Transaction-scoped lock per target+category so simultaneous identical submissions (a spam burst) serialise and
    // the check cannot be raced. Both callers run insert() inside a transaction.
    await client.query('SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1::text,21081))',
      [`notice:${targetType}:${targetId}:${illegalityCategory}`]);
    const dup=await client.query(
      `SELECT id,status,created_at,target_state FROM public.basubasa_illegal_content_reports
        WHERE target_type=$1 AND target_id=$2 AND illegality_category=$3
          AND reporter_account_id IS NOT DISTINCT FROM $4
          AND status IN ('received','reviewing')
          AND created_at > now() - interval '1 hour'
          AND lower(regexp_replace(btrim(explanation),'\\s+',' ','g'))=lower(regexp_replace(btrim($5::text),'\\s+',' ','g'))
        ORDER BY created_at DESC LIMIT 1`,
      [targetType,targetId,illegalityCategory,reporterAccountId,explanation]);
    if(dup.rowCount)return {...dup.rows[0],duplicate:true};
    const result=await client.query(
      `INSERT INTO public.basubasa_illegal_content_reports
       (reporter_account_id,reporter_email,reporter_name,target_type,target_id,
        illegality_category,explanation,legal_reference,
        status,target_state)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,
        $9,$10)
       RETURNING id,status,created_at,target_state`,
      [reporterAccountId,
       keepIdentity&&reporterEmail?reporterEmail.trim():null,
       keepIdentity&&reporterName?reporterName.trim():null,
       targetType,targetId,illegalityCategory,explanation.trim(),
       legalReference?legalReference.trim():null,
       // Child exploitation and terrorism are prioritised in the moderator queue (ORDER BY below). They are stored as
       // 'received': the illegal_report_state constraint only allows 'urgent_escalated' together with processed_at,
       // so inserting it at intake made every such notice fail (fix PL1-FIX-1).
       'received',targetState]);
    if(result.rowCount!==1||!result.rows[0])throw new Error('LEGAL_REPORT_WRITE_MISSING');
    return result.rows[0];
    };
    // Public reporting remains available without an account. When the notice
    // is attributed to an account, bind that attribution to the current session
    // inside the same transaction. Never silently downgrade a revoked session
    // to an anonymous submission, or disclose reporter identity in the receipt.
    const row=reporterAccountId
      ?await accountWriterTransaction(pool,[reporterAccountId],insert,{user:req.user,allowRestricted:true})
      :await (async()=>{ // R-1: anonymous notices also run in one short transaction (lock + check + insert)
        const c=await pool.connect();
        try{await c.query('BEGIN');const r=await insert(c);await c.query('COMMIT');return r;}
        catch(err){try{await c.query('ROLLBACK');}catch{}throw err;}
        finally{c.release();}
      })();
    if(row.duplicate){
      // Abuse signal kept apart from the legal record: a counter-style log line with no notifier data or content.
      logFailureSafely('api.notice','duplicate_notice_suppressed',illegalityCategory);
      return res.status(200).json({success:true,duplicate:true,report:{
        id:row.id,status:row.status,createdAt:row.created_at,targetState:row.target_state,
        notice:'We already received this notice a short time ago and it is in the review queue. You do not need to send it again.'
      }});
    }
    return res.status(201).json({success:true,report:{
      id:row.id,status:row.status,createdAt:row.created_at,targetState:row.target_state,
      notice:row.target_state==='removed'
        ?'Your notice has been received. The content you reported is already unavailable on Basubasa; your notice is still recorded and reviewed.'
        :'Your report has been received. We are required to review reports of illegal content promptly.'
    }});
  }catch(e){
    if(e.code==='SOCIAL_AUTHORIZATION_DENIED')return reply(res,401,'Session no longer valid');
    // B-1: a reference that matches no Basubasa content (malformed, mistyped or fabricated). Not silently dropped:
    // the notifier is told exactly that and where to send notices about anything else.
    if(e.code==='NOTICE_TARGET_NOT_FOUND')return res.status(422).json({success:false,code:'NOTICE_TARGET_NOT_FOUND',
      error:'We could not find that content on Basubasa. Check the link. If your notice concerns something else, or content removed long ago, contact the legal address on the Terms page.'});
    logFailureSafely('api.route','Illegal content report error:',e.code||'error');
    return reply(res,500,'Could not submit report');
  }
});

// ============================================================================
// ADMIN: Data Subject Request Processing
// ============================================================================

const admin=express.Router();
admin.use(requireAuth,requireAdmin);
router.use('/admin',admin);

// List pending data subject requests
admin.get('/data-requests',async(req,res)=>{
  const status=typeof req.query.status==='string'?req.query.status:'pending';
  if(!['pending','processing','completed','denied','expired','all'].includes(status)){
    return reply(res,400,'Invalid status');
  }
  try{
    const r=await pool.query(
      `SELECT d.id,d.account_id AS "accountId",d.request_type AS "requestType",
       d.status,d.scope_description AS "scopeDescription",
       d.deadline_at AS "deadlineAt",d.created_at AS "createdAt"
       FROM public.basubasa_data_subject_requests d
       WHERE ($1='all' OR d.status=$1)
       ORDER BY d.deadline_at ASC, d.created_at ASC LIMIT 100`,[status]);
    return res.json({success:true,requests:r.rows});
  }catch(e){
    logFailureSafely('api.route','Admin DSR list error:',e.code||'error');
    return reply(res,500,'Could not load requests');
  }
});

// Process a data subject request
admin.post('/data-requests/:requestId/:action',async(req,res)=>{
  if(!validId(req.params.requestId))return reply(res,400,'Invalid request ID');
  if(!['process','complete','deny'].includes(req.params.action))return reply(res,404,'Action not found');
  const {note,exportReference}=req.body||{};
  if(req.params.action==='deny'&&(typeof note!=='string'||note.trim().length<10||note.length>2000))
    return reply(res,400,'A detailed denial reason is required');
  // Client-supplied references cannot attest to an actual export artifact.
  if(exportReference!==undefined)
    return reply(res,400,'External export references are not accepted');
  try{
    const {processDsrAdminMutation}=require('../services/privacyDsrAdminMutation');
    const result=await processDsrAdminMutation({pool,user:req.user,
      requestId:req.params.requestId,action:req.params.action,note});
    return res.json({success:true,...result});
  }catch(e){
    if(e.name==='DsrActionError'&&[400,401,403,404,409].includes(e.status))
      return reply(res,e.status,e.message);
    logFailureSafely('api.route','Admin DSR action error:',e.code||'error');
    return reply(res,500,'Could not process request');
  }
});

// ============================================================================
// ADMIN: Illegal Content Report Processing
// ============================================================================

// B-1: list for the operator dashboard. Confidential by default: no notifier identity, no notice text, no target
// content. 'pending' = received + reviewing. Pending before processed; urgent categories first; oldest first.
admin.get('/illegal-content-reports',async(req,res)=>{
  const status=typeof req.query.status==='string'?req.query.status:'pending';
  if(!['pending','received','reviewing','actioned','dismissed','escalated_authority','urgent_escalated','all'].includes(status)){
    return reply(res,400,'Invalid status');
  }
  try{
    const r=await pool.query(
      `SELECT n.id,n.target_type AS "targetType",n.illegality_category AS "category",n.status,
       n.target_state AS "targetState",n.created_at AS "createdAt",n.processed_at AS "processedAt",
       (n.illegality_category IN ('child_exploitation','terrorism')) AS urgent,
       CASE WHEN n.processed_by_account_id IS NULL THEN NULL
            ELSE json_build_object('username',np.username,'role',pa.role) END AS assignee,
       al.alert,cs.child_safety AS "childSafety"
       FROM public.basubasa_illegal_content_reports n
       LEFT JOIN public.accounts pa ON pa.id=n.processed_by_account_id
       LEFT JOIN public.normal_profiles np ON np.account_id=n.processed_by_account_id
       LEFT JOIN LATERAL (SELECT json_build_object('state',a.state,'kind',a.kind,'attempts',a.attempts,
            'lastError',a.last_error_class,'id',a.id) AS alert
          FROM public.basubasa_operator_alerts a WHERE a.notice_id=n.id ORDER BY a.created_at DESC, a.id DESC LIMIT 1) al ON true
       LEFT JOIN LATERAL (SELECT json_build_object('id',c.id,'status',c.status) AS child_safety
          FROM public.basubasa_child_safety_reports c WHERE c.source_report_id=n.id LIMIT 1) cs ON true
       WHERE ($1='all' OR ($1='pending' AND n.status IN ('received','reviewing')) OR n.status=$1)
       ORDER BY CASE WHEN n.status IN ('received','reviewing') THEN 0 ELSE 1 END,
         CASE WHEN n.illegality_category IN ('child_exploitation','terrorism') THEN 0 ELSE 1 END,
         n.created_at ASC LIMIT 100`,[status]);
    const counts=await pool.query(
      `SELECT count(*) FILTER (WHERE status IN ('received','reviewing'))::int AS pending,
              count(*) FILTER (WHERE status IN ('received','reviewing') AND illegality_category IN ('child_exploitation','terrorism'))::int AS "urgentPending",
              (SELECT count(*)::int FROM public.basubasa_operator_alerts WHERE state='failed') AS "failedAlerts"
       FROM public.basubasa_illegal_content_reports`);
    return res.json({success:true,reports:r.rows,summary:counts.rows[0]});
  }catch(e){
    logFailureSafely('api.route','Admin illegal reports list error:',e.code||'error');
    return reply(res,500,'Could not load reports');
  }
});

// B-1: one notice with its full history. The notice text and notifier contact are shown only here (needed to assess
// the notice and to inform the notifier); never in lists, alerts or emails.
admin.get('/illegal-content-reports/:reportId',async(req,res)=>{
  if(!validId(req.params.reportId))return reply(res,400,'Invalid report ID');
  try{
    const n=await pool.query(
      `SELECT n.id,n.target_type AS "targetType",n.target_id AS "targetId",n.illegality_category AS "category",
       n.explanation,n.legal_reference AS "legalReference",n.status,n.target_state AS "targetState",
       n.decision_note AS "decisionNote",n.escalated_to AS "escalatedTo",n.escalated_at AS "escalatedAt",
       n.processed_at AS "processedAt",n.created_at AS "createdAt",
       (n.illegality_category IN ('child_exploitation','terrorism')) AS urgent,
       (n.reporter_account_id IS NOT NULL) AS "notifierSignedIn",
       CASE WHEN n.reporter_email IS NULL AND n.reporter_name IS NULL THEN NULL
            ELSE json_build_object('name',n.reporter_name,'email',n.reporter_email) END AS "notifierContact"
       FROM public.basubasa_illegal_content_reports n WHERE n.id=$1`,[req.params.reportId]);
    if(!n.rowCount)return reply(res,404,'Report not found');
    const events=await pool.query(
      `SELECT e.event,e.from_status AS "fromStatus",e.to_status AS "toStatus",e.detail,e.created_at AS "createdAt",
       CASE WHEN e.actor_account_id IS NULL THEN NULL ELSE json_build_object('username',np.username) END AS actor
       FROM public.basubasa_legal_notice_events e
       LEFT JOIN public.normal_profiles np ON np.account_id=e.actor_account_id
       WHERE e.notice_id=$1 ORDER BY e.id`,[req.params.reportId]);
    const alerts=await pool.query(
      `SELECT id,kind,state,attempts,last_error_class AS "lastError",created_at AS "createdAt",sent_at AS "sentAt"
       FROM public.basubasa_operator_alerts WHERE notice_id=$1 ORDER BY id`,[req.params.reportId]);
    return res.json({success:true,report:n.rows[0],history:events.rows,alerts:alerts.rows});
  }catch(e){
    logFailureSafely('api.route','Admin illegal report detail error:',e.code||'error');
    return reply(res,500,'Could not load report');
  }
});

// B-1: an admin re-queues a failed alert (recorded in the notice history). Only 'failed' alerts can be retried.
admin.post('/operator-alerts/:alertId/retry',async(req,res)=>{
  if(!/^[0-9]{1,18}$/.test(String(req.params.alertId)))return reply(res,400,'Invalid alert ID');
  try{
    const {runAuthorizedAdminMutation}=require('../services/adminMutationAuthorization');
    const result=await runAuthorizedAdminMutation({pool,user:req.user,work:async(client,actorId,revalidate)=>{
      const a=await client.query(`SELECT id,notice_id,state FROM public.basubasa_operator_alerts WHERE id=$1 FOR UPDATE`,[req.params.alertId]);
      if(!a.rowCount)throw new AdminMutationAuthorizationError(404,'Alert not found');
      await revalidate();
      if(a.rows[0].state!=='failed')throw new AdminMutationAuthorizationError(409,'Only failed alerts can be retried');
      await client.query(`UPDATE public.basubasa_operator_alerts SET state='pending',next_attempt_at=clock_timestamp(),
        last_error_class='ADMIN_RETRY_REQUESTED' WHERE id=$1 AND state='failed'`,[a.rows[0].id]);
      await recordNoticeEvent(client,{noticeId:a.rows[0].notice_id,event:'alert_retry',actorId,detail:{alert:String(a.rows[0].id)}});
      return {alertId:a.rows[0].id,state:'pending'};
    }});
    return res.json({success:true,...result});
  }catch(e){
    if(e.name==='AdminMutationAuthorizationError'&&[401,403,404,409].includes(e.status))return reply(res,e.status,e.message);
    logFailureSafely('api.route','Admin alert retry error:',e.code||'error');
    return reply(res,500,'Could not retry alert');
  }
});

// B-2: protected view of the reported TEXT for assessment. Admin only, no-store, text only (never media, URLs or
// thumbnails), and every view is recorded in the notice history.
const PROTECTED_TEXT_SQL=Object.freeze({
  post:`SELECT content AS text,(media_id IS NOT NULL) AS media,(deleted_at IS NOT NULL OR erased_at IS NOT NULL) AS removed FROM public.posts WHERE id=$1`,
  comment:`SELECT content AS text,false AS media,(deleted_at IS NOT NULL OR erased_at IS NOT NULL) AS removed FROM public.comments WHERE id=$1`
});
admin.get('/illegal-content-reports/:reportId/protected-target',async(req,res)=>{
  if(!validId(req.params.reportId))return reply(res,400,'Invalid report ID');
  res.set({'Cache-Control':'no-store','Pragma':'no-cache'});
  try{
    const {runAuthorizedAdminMutation}=require('../services/adminMutationAuthorization');
    const result=await runAuthorizedAdminMutation({pool,user:req.user,work:async(client,actorId,revalidate)=>{
      const r=await client.query(`SELECT id,target_type,target_id FROM public.basubasa_illegal_content_reports WHERE id=$1`,[req.params.reportId]);
      if(!r.rowCount)throw new AdminMutationAuthorizationError(404,'Report not found');
      await revalidate();
      const sql=Object.hasOwn(PROTECTED_TEXT_SQL,r.rows[0].target_type)?PROTECTED_TEXT_SQL[r.rows[0].target_type]:null;
      if(!sql)throw new AdminMutationAuthorizationError(409,'No text view for this target type');
      const t=await client.query(sql,[r.rows[0].target_id]);
      await recordNoticeEvent(client,{noticeId:r.rows[0].id,event:'protected_view',actorId,detail:{found:t.rowCount===1}});
      if(!t.rowCount)return {found:false};
      return {found:true,text:t.rows[0].text??'',mediaAttached:t.rows[0].media===true,removed:t.rows[0].removed===true};
    }});
    return res.json({success:true,target:result});
  }catch(e){
    if(e.name==='AdminMutationAuthorizationError'&&[401,403,404,409].includes(e.status))return reply(res,e.status,e.message);
    logFailureSafely('api.route','Protected target view error:',e.code||'error');
    return reply(res,500,'Could not load reported content');
  }
});

// B-2: protected child-safety escalation of a child_exploitation notice, after human assessment.
// One transaction: quarantine the reported content, open the canonical child-safety incident (evidence hold, account
// restriction as defined by the canonical process), mark the notice escalated, record history. Any failure rolls back
// everything: the notice stays pending and a failure event is recorded separately. Never triggered by intake.
const CHILD_SAFETY_CONTENT_TYPE=Object.freeze({post:'post',comment:'comment',profile:'account'});
admin.post('/illegal-content-reports/:reportId/child-safety-escalate',async(req,res)=>{
  if(!validId(req.params.reportId))return reply(res,400,'Invalid report ID');
  const {note,assessed}=req.body||{};
  if(typeof note!=='string'||note.trim().length<20||note.length>4000)return reply(res,400,'An assessment note is required');
  if(assessed!==true)return reply(res,400,'Confirm the human assessment before escalating');
  try{
    const {runAuthorizedAdminMutation}=require('../services/adminMutationAuthorization');
    const {childSafetyIncidentTx}=require('../services/childSafetyService');
    const result=await runAuthorizedAdminMutation({pool,user:req.user,work:async(client,actorId,revalidate)=>{
      const r=await client.query(`SELECT * FROM public.basubasa_illegal_content_reports WHERE id=$1 FOR UPDATE`,[req.params.reportId]);
      if(!r.rowCount)throw new AdminMutationAuthorizationError(404,'Report not found');
      await revalidate();
      const report=r.rows[0];
      if(report.illegality_category!=='child_exploitation')throw new AdminMutationAuthorizationError(409,'Only child-exploitation notices use this escalation');
      if(!['received','reviewing'].includes(report.status))throw new AdminMutationAuthorizationError(409,'Report already processed');
      const existing=await client.query(`SELECT id FROM public.basubasa_child_safety_reports WHERE source_report_id=$1`,[report.id]);
      if(existing.rowCount)throw new AdminMutationAuthorizationError(409,'A child-safety incident already exists for this notice');
      const contentType=Object.hasOwn(CHILD_SAFETY_CONTENT_TYPE,report.target_type)?CHILD_SAFETY_CONTENT_TYPE[report.target_type]:null;
      if(!contentType)throw new AdminMutationAuthorizationError(409,'This target needs the media child-safety workflow');
      const owner=report.target_type==='profile'?report.target_id:await legalReportTargetOwner(client,report);
      if(!owner)throw new AdminMutationAuthorizationError(409,'Reported content has no identifiable owner; keep the notice pending and handle it manually');
      let quarantined=false;
      if(report.target_type==='post'||report.target_type==='comment'){
        const cfg=REMOVABLE_ILLEGAL_TARGETS[report.target_type];
        const q=await client.query(`UPDATE public.${cfg.table} SET deleted_at=clock_timestamp() WHERE id=$1 AND deleted_at IS NULL`,[report.target_id]);
        quarantined=q.rowCount===1;
        await client.query(`DELETE FROM public.notifications WHERE ${cfg.notificationColumn}=$1`,[report.target_id]);
      }
      const incident=await childSafetyIncidentTx(client,{sourceReportId:report.id,detectedBy:'user_report',
        targetAccountId:owner,contentType,contentId:report.target_id});
      const u=await client.query(`UPDATE public.basubasa_illegal_content_reports SET status='urgent_escalated',
          decision_note=$2,processed_by_account_id=$3,escalated_to=$4,escalated_at=clock_timestamp(),
          processed_at=clock_timestamp(),updated_at=clock_timestamp()
        WHERE id=$1 AND status IN ('received','reviewing')`,
        [report.id,note.trim(),actorId,'child_safety_incident:'+incident.id]);
      if(u.rowCount!==1)throw new AdminMutationAuthorizationError(409,'Report changed during escalation');
      await recordNoticeEvent(client,{noticeId:report.id,event:'child_safety_escalate',fromStatus:report.status,
        toStatus:'urgent_escalated',actorId,detail:{incident:incident.id,quarantined,accountRestricted:incident.accountRestricted===true}});
      return {reportId:report.id,status:'urgent_escalated',incidentId:incident.id,quarantined,accountRestricted:incident.accountRestricted===true};
    }});
    return res.json({success:true,...result});
  }catch(e){
    if(e.name==='AdminMutationAuthorizationError'&&[401,403,404,409].includes(e.status))return reply(res,e.status,e.message);
    // Unique index race (two admins at once): the other escalation won; this one changed nothing.
    if(e.code==='23505')return reply(res,409,'A child-safety incident already exists for this notice');
    logFailureSafely('api.route','Child-safety escalation error:',e.code||'error');
    // Everything above rolled back. Record the failed attempt separately (best effort) and keep the notice pending.
    try{
      await pool.query(`INSERT INTO public.basubasa_legal_notice_events (notice_id,event,actor_account_id,detail)
        SELECT id,'child_safety_escalation_failed',$2,jsonb_build_object('error',$3::text)
        FROM public.basubasa_illegal_content_reports WHERE id=$1`,
        [req.params.reportId,req.user?.id??null,String(e.code||e.name||'ERROR').slice(0,60)]);
    }catch(auditError){logFailureSafely('api.route','Escalation failure audit error:',auditError.code||'error');}
    return reply(res,503,'Escalation failed. The notice remains pending; retry, or handle it manually.');
  }
});

admin.post('/illegal-content-reports/:reportId/:action',async(req,res)=>{
  if(!validId(req.params.reportId))return reply(res,400,'Invalid report ID');
  if(!['review','action','dismiss','escalate'].includes(req.params.action))
    return reply(res,404,'Action not found');
  const {note,escalatedTo}=req.body||{};
  if(['action','dismiss','escalate'].includes(req.params.action)&&(typeof note!=='string'||note.trim().length<20||note.length>4000))
    return reply(res,400,'A decision note is required');
  if(req.params.action==='escalate'&&(typeof escalatedTo!=='string'||!escalatedTo.trim()))
    return reply(res,400,'Escalation target required');
  try{
    const {runAuthorizedAdminMutation}=require('../services/adminMutationAuthorization');
    const result=await runAuthorizedAdminMutation({pool,user:req.user,work:async(client,actorId,revalidate)=>{
      const r=await client.query(
        `SELECT * FROM public.basubasa_illegal_content_reports WHERE id=$1 FOR UPDATE`,
        [req.params.reportId]);
      if(!r.rowCount)throw new AdminMutationAuthorizationError(404,'Report not found');
      await revalidate();
      const report=r.rows[0];
      // B-2: a child-exploitation notice is acted on only through the protected child-safety escalation below
      // (incident + evidence hold + quarantine). Plain removal or external escalation would bypass it.
      if(report.illegality_category==='child_exploitation'&&['action','escalate'].includes(req.params.action))
        throw new AdminMutationAuthorizationError(409,'Use child-safety escalation for this notice');
      if(!['received','reviewing','urgent_escalated'].includes(report.status)||
         (req.params.action==='review'&&report.status==='reviewing'))
        throw new AdminMutationAuthorizationError(409,'Report already processed');
      // Apply and verify the content change BEFORE marking the legal report as
      // actioned. Any failure rolls the whole transaction back.
      const restricted=req.params.action==='action'
        ?await restrictIllegalReportTarget(client,report):null;
      const affectedAccountId=req.params.action==='dismiss'
        ?await legalReportTargetOwner(client,report)
        :restricted?.accountId??null;
      const statusMap={review:'reviewing',action:'actioned',dismiss:'dismissed',escalate:'escalated_authority'};
      const newStatus=statusMap[req.params.action];
      const update=`UPDATE public.basubasa_illegal_content_reports SET
        status=$2,decision_note=$3,processed_by_account_id=$4,
        ${req.params.action==='escalate'?'escalated_to=$5,escalated_at=clock_timestamp(),':''}
        processed_at=${['action','dismiss','escalate'].includes(req.params.action)?'clock_timestamp()':'NULL'},
        updated_at=clock_timestamp() WHERE id=$1`;
      const params=req.params.action==='escalate'
        ?[report.id,newStatus,note?note.trim():null,actorId,escalatedTo.trim()]
        :[report.id,newStatus,note?note.trim():null,actorId];
      const updated=await client.query(update,params);
      if(updated.rowCount!==1)
        throw new AdminMutationAuthorizationError(409,'Report changed during decision');
      await recordNoticeEvent(client,{noticeId:report.id,event:req.params.action,fromStatus:report.status,
        toStatus:newStatus,actorId,detail:req.params.action==='escalate'?{escalatedTo:escalatedTo.trim().slice(0,200)}:{}});
      if(['action','dismiss'].includes(req.params.action)){
        const audited=await client.query(
          `INSERT INTO public.basubasa_moderation_transparency
           (illegal_report_id,decision_type,legal_basis,explanation,affected_content_type,
            affected_content_id,affected_account_id,decided_by_account_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
           [report.id,
            req.params.action==='action'?'content_removed':'report_dismissed',
            report.illegality_category==='child_exploitation'?'child_safety':
            report.illegality_category==='terrorism'?'illegal_content':'terms_of_service',
            `${req.params.action==='action'?'Content removed':'Report dismissed'} after review: ${note.trim()}`,
            report.target_type==='profile'?'account':report.target_type,
            report.target_id,affectedAccountId,actorId]);
        if(audited.rowCount!==1)throw new Error('Illegal report audit not applied');
      }
      return {reportId:report.id,status:newStatus};
    }});
    return res.json({success:true,...result});
  }catch(e){
    if(e.name==='AdminMutationAuthorizationError'&&[401,403,404,409].includes(e.status))
      return reply(res,e.status,e.message);
    logFailureSafely('api.route','Admin illegal report action error:',e.code||'error');
    return reply(res,500,'Could not process report');
  }
});

// ============================================================================
// ADMIN: Child Safety Management
// ============================================================================

// Separate privileged late intake; the ordinary strict incident writer is unchanged.
admin.post('/child-safety-reports/late-post-intake',async(req,res)=>{
  if(process.env.BASUBASA_TRUSTED_LATE_CHILD_INTAKE_ENABLED!=='1')
    return reply(res,404,'API endpoint not found');
  try{
    const {createTrustedLateChildPostIncident}=require('../services/trustedLateChildSafetyCandidate');
    const result=await createTrustedLateChildPostIncident(pool,req,req.body);
    if(result.abort)return reply(res,result.status,result.error);
    return res.status(201).json({success:true,incident:result.incident});
  }catch(e){
    // Permission/trigger failures and uncertain COMMIT never become success.
    logFailureSafely('api.route','Late child-safety intake:',e.code||e.name);
    return reply(res,503,'Late incident intake unavailable');
  }
});

admin.get('/child-safety-reports',async(req,res)=>{
  const status=typeof req.query.status==='string'?req.query.status:'urgent';
  if(!['urgent','reported','confirmed','resolved','all'].includes(status)){
    return reply(res,400,'Invalid status');
  }
  try{
    const r=await pool.query(
      `SELECT id,target_account_id AS "targetAccountId",content_type AS "contentType",
       content_id AS "contentId",detected_by AS "detectedBy",status,
       external_report_id AS "externalReportId",external_authority AS "externalAuthority",
       created_at AS "createdAt"
       FROM public.basubasa_child_safety_reports
       WHERE ($1='all' OR status=$1)
       ORDER BY CASE WHEN status='urgent' THEN 0 ELSE 1 END,
       created_at ASC LIMIT 50`,[status]);
    return res.json({success:true,reports:r.rows});
  }catch(e){
    logFailureSafely('api.route','Child safety list error:',e.code||'error');
    return reply(res,500,'Could not load reports');
  }
});

admin.post('/child-safety-reports/:reportId/report-authority',async(req,res)=>{
  if(!validId(req.params.reportId))return reply(res,400,'Invalid report ID');
  const {externalReportId,authority,notes}=req.body||{};
  if(typeof authority!=='string'||!authority.trim())return reply(res,400,'Authority name required');
  try{
    const {runAuthorizedAdminMutation}=require('../services/adminMutationAuthorization');
    const result=await runAuthorizedAdminMutation({pool,user:req.user,work:async(client,actorId,revalidate)=>{
      const r=await client.query(
        `SELECT * FROM public.basubasa_child_safety_reports WHERE id=$1 FOR UPDATE`,
        [req.params.reportId]);
      if(!r.rowCount)throw new AdminMutationAuthorizationError(404,'Report not found');
      await revalidate();
      if(!['urgent','confirmed'].includes(r.rows[0].status))
        throw new AdminMutationAuthorizationError(409,'Authority report already processed');
      await client.query(
        `UPDATE public.basubasa_child_safety_reports SET
         status='reported',external_report_id=$2,external_authority=$3,
         reported_to_authority_at=clock_timestamp(),
         processed_by_account_id=$4,notes=$5,updated_at=clock_timestamp()
         WHERE id=$1`,
        [req.params.reportId,externalReportId||null,authority.trim(),actorId,notes?notes.trim():null]);
      return {reportId:req.params.reportId,status:'reported'};
    }});
    return res.json({success:true,...result});
  }catch(e){
    if(e.name==='AdminMutationAuthorizationError'&&[401,403,404,409].includes(e.status))
      return reply(res,e.status,e.message);
    logFailureSafely('api.route','Child safety authority report error:',e.code||'error');
    return reply(res,500,'Could not update report');
  }
});

// ============================================================================
// PUBLIC: Regulatory Contacts (no auth required)
// ============================================================================

router.get('/legal/contacts',async(req,res)=>{
  try{
    const r=await pool.query(
      `SELECT jurisdiction,contact_type AS "contactType",contact_name AS "contactName",
       contact_email AS "contactEmail",contact_address AS "contactAddress"
       FROM public.basubasa_regulatory_contacts ORDER BY jurisdiction`);
    return res.json({success:true,contacts:r.rows});
  }catch(e){
    logFailureSafely('api.route','Legal contacts error:',e.code||'error');
    return reply(res,500,'Could not load contacts');
  }
});

// ============================================================================
// PUBLIC: Platform Transparency Summary (DSA Art 24)
// ============================================================================

router.get('/transparency/summary',async(req,res)=>{
  try{
    // Aggregated, non-identifying statistics
    const stats=await pool.query(`
      SELECT
        (SELECT COUNT(*)::int FROM public.basubasa_moderation_transparency
         WHERE decided_at > clock_timestamp() - INTERVAL '30 days') AS "decisionsLast30Days",
        (SELECT COUNT(*)::int FROM public.basubasa_moderation_transparency
         WHERE automated_detection=true AND decided_at > clock_timestamp() - INTERVAL '30 days') AS "automatedDetections30Days",
        (SELECT COUNT(*)::int FROM public.basubasa_illegal_content_reports
         WHERE created_at > clock_timestamp() - INTERVAL '30 days') AS "illegalReportsLast30Days",
        (SELECT COUNT(*)::int FROM public.basubasa_data_subject_requests
         WHERE created_at > clock_timestamp() - INTERVAL '30 days') AS "dataRequestsLast30Days",
        (SELECT ROUND(AVG(EXTRACT(EPOCH FROM (processed_at - created_at))/86400)::numeric,1)
         FROM public.basubasa_data_subject_requests
         WHERE processed_at IS NOT NULL AND created_at > clock_timestamp() - INTERVAL '90 days') AS "avgDataRequestDays"
    `);
    return res.json({success:true,summary:stats.rows[0],
      notice:'This summary provides aggregate platform transparency data as required by applicable regulations.'});
  }catch(e){
    logFailureSafely('api.route','Transparency summary error:',e.code||'error');
    return reply(res,500,'Could not load transparency data');
  }
});

module.exports=router;
