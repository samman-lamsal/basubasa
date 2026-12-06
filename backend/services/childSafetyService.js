'use strict';
// Child safety enforcement service.
// Provides age-related access controls, minor detection, content restrictions,
// and urgent escalation for child exploitation content.
//
// This is a technical enforcement layer. Actual age verification (photo ID,
// third-party services) requires external integration. The backend enforces
// the policy decisions that result from such verification.

const {logError:logFailureSafely}=require('./safeErrorLog');
const agePolicy=require('./agePolicy');

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MIN_AGE=13; // COPPA and most jurisdictions
const ADULT_AGE=18;

// A declared DOB is not itself independent age verification.
async function isMinor(pool,accountId){
 try{
  const r=await pool.query(`SELECT date_of_birth::text,is_minor,age_verified_at,
   age_verified_dob::text,age_verification_method FROM public.accounts WHERE id=$1`,[accountId]);
  return r.rowCount?agePolicy.ageState(r.rows[0]):{known:false,minor:null,verified:false,age:null};
 }catch(e){logFailureSafely('api.service','Age status check failed:',e.code||'error');
  return {known:false,minor:null,verified:false,age:null};}
}
// Legacy unbound writers are deliberately disabled; clients must use the
// session-locked atomic age endpoint. No caller may bypass the verification gate.
async function setDateOfBirth(){return 'Use the session-bound age declaration endpoint';}
async function applyMinorRestrictions(){throw new Error('Minor restrictions require atomic age transaction');}

// Create a child safety incident report for urgent escalation.
// This MUST be called for any content flagged as potential child exploitation.
// B-2 (REVIEW ONLY): the incident core runs inside the CALLER's transaction (childSafetyIncidentTx), so an admin
// escalation can open the incident, quarantine the content and record the decision atomically. The original
// createChildSafetyReport(pool, ...) keeps its behaviour by wrapping the same core in its own transaction.
// SEC-09: pure validation, run BEFORE any connection is acquired (and again inside the transaction core).
function validateChildSafetyParams({detectedBy,targetAccountId,contentType,contentId,mediaId}){
  if(!UUID.test(targetAccountId)||!contentType||!UUID.test(contentId)){
    throw new Error('Invalid child safety report parameters');
  }
  const validDetection=new Set(['user_report','automated_scan','moderator_review','external_tip']);
  if(!validDetection.has(detectedBy))throw new Error('Invalid detection method');
  const hasMedia=mediaId!==undefined && mediaId!==null;
  if(hasMedia && (typeof mediaId!=='string'||!UUID.test(mediaId))){
    throw new Error('Invalid child safety report media ID');
  }
  // Only these incident kinds can be media-free. A text Post is checked against
  // its locked database row below; callers cannot omit its existing attachment.
  const nonMediaTypes=new Set(['account','comment','text']);
  if(!hasMedia && contentType!=='post' && !nonMediaTypes.has(contentType)){
    throw new Error('Media ID required for this child safety incident');
  }
  return hasMedia?mediaId.toLowerCase():undefined;
}

async function childSafetyIncidentTx(client,params){
  const {sourceReportId,detectedBy,targetAccountId,contentType,contentId}=params;
  let mediaId=validateChildSafetyParams(params);
  const hasMedia=mediaId!==undefined;

    // A caller-supplied attachment is not authoritative. Bind the evidence to
    // the Post owned by targetAccountId inside the same transaction, even when
    // mediaId was supplied. Reject a different/unattached object before any
    // incident or account write. No unverified media reference is persisted.
    if(contentType==='post'){
      const post=await client.query(
        'SELECT media_id FROM public.posts WHERE id=$1 AND account_id=$2 FOR UPDATE',
        [contentId,targetAccountId]);
      if(post.rowCount!==1)throw new Error('Child safety incident Post unavailable');
      const attached=post.rows[0].media_id;
      if(attached!==null && (typeof attached!=='string'||!UUID.test(attached))){
        throw new Error('Child safety Post has invalid attachment identity');
      }
      const actualMediaId=attached===null?null:attached.toLowerCase();
      if(hasMedia && mediaId!==actualMediaId){
        throw new Error('Child safety incident media does not belong to the Post');
      }
      mediaId=actualMediaId;
    }

    // Create the incident report
    const result=await client.query(
      `INSERT INTO public.basubasa_child_safety_reports
       (source_report_id,detected_by,target_account_id,content_type,content_id,
        media_id,status)
       VALUES ($1,$2,$3,$4,$5,$6,'urgent')
       RETURNING id`,
      [sourceReportId||null,detectedBy,targetAccountId,contentType,contentId,
       mediaId||null]);

    // Immediately restrict the target account
    const restricted=await client.query(
      `UPDATE public.accounts SET status='restricted' WHERE id=$1 AND status='active'`,
      [targetAccountId]);

    // This establishes DB retention only, never verified physical preservation.
    // The installed guard locks media against cleanup; every SQL failure aborts
    // the report. Other reasons are independent and must never be overwritten.
    if(mediaId){
      const hold=await client.query(
        `INSERT INTO public.basubasa_media_cleanup_holds (media_id,reason,expires_at)
         VALUES ($1,'child_safety_investigation',NULL)
         ON CONFLICT (media_id,reason) DO UPDATE SET expires_at=NULL
         RETURNING media_id,reason,expires_at`, [mediaId]);
      if(hold.rowCount!==1 || hold.rows[0].media_id!==mediaId ||
         hold.rows[0].reason!=='child_safety_investigation' || hold.rows[0].expires_at!==null){
        throw new Error('Durable child safety DB hold not established');
      }
    }

    const response={id:result.rows[0].id,status:'urgent',accountRestricted:restricted.rowCount===1};
    if(!response.id)throw new Error('Child safety report ID missing');
    return response;
}

async function createChildSafetyReport(pool,params){
  validateChildSafetyParams(params);
  const client=await pool.connect();
  let began=false, commitAttempted=false, committed=false, discard, originalError;
  try{
    await client.query('BEGIN');
    began=true;
    await client.query('SET LOCAL lock_timeout = \'3s\'');
    const incident=await childSafetyIncidentTx(client,params);
    const response={id:incident.id,status:'urgent'};
    commitAttempted=true;
    await client.query('COMMIT');
    committed=true;
    return response;
  }catch(e){
    originalError=e;
    if(!began || (commitAttempted&&!committed))discard=e;
    if(began&&!commitAttempted&&!committed){
      try{await client.query('ROLLBACK');}catch(rollbackError){discard=rollbackError;}
    }
    logFailureSafely('api.service',e);
    throw e;
  }finally{
    try{client.release(discard);}catch(releaseError){
      if(!originalError)throw releaseError;
    }
  }
}

// Check age-gated content access. Returns true if allowed.
function checkAgeGatedAccess(accountAge,requiredAge){
  return agePolicy.canAccess(accountAge,requiredAge);
}

module.exports=Object.freeze({
  isMinor,
  setDateOfBirth,
  applyMinorRestrictions,
  createChildSafetyReport,
  childSafetyIncidentTx,
  checkAgeGatedAccess,
  MIN_AGE,
  ADULT_AGE
});
