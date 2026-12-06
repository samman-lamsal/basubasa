'use strict';
const {logError:logFailureSafely}=require('./safeErrorLog');
const agePolicy=require('./agePolicy');

// Ad eligibility and brand safety assessment service.
// Explicit safety clearance and verified adult ownership are both required.
// Monetization features remain disabled by default.
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Until scanner approval is attested, only an explicit moderator clearance is
// eligible; absent rows, flagged media, active holds and unresolved reports fail closed.
async function checkAdEligibility(pool,contentType,contentId){
 if(!['post','reel'].includes(contentType)||!UUID.test(contentId))
  return {eligible:false,reason:'invalid_input'};
 try{
  const post=contentType==='post';
  const table=post?'posts':'reels',col=post?'post_id':'reel_id';
  const mediaExpr=post?'content.media_id':'content.video_media_id';
  const sql=`SELECT e.eligible,e.ineligibility_reason,
   owner.date_of_birth::text,owner.is_minor,owner.age_verified_at,
   owner.age_verified_dob::text,owner.age_verification_method
   FROM public.basubasa_ad_eligibility e
   JOIN public.${table} content ON content.id=e.${col}
   JOIN public.accounts owner ON owner.id=content.account_id
   LEFT JOIN public.media_assets media ON media.id=${mediaExpr}
   WHERE e.${col}=$1 AND e.eligible=true AND e.assessed_by='moderator'
    AND e.assessed_by_account_id IS NOT NULL AND content.deleted_at IS NULL
    AND owner.status='active' AND owner.is_minor IS DISTINCT FROM true
    AND owner.deletion_requested_at IS NULL AND owner.deactivated_at IS NULL
    AND (${mediaExpr} IS NULL OR (media.status='ready' AND media.deleted_at IS NULL
     AND media.public_delivery_status='approved' AND media.public_delivery_approved_at IS NOT NULL))
    AND NOT EXISTS (SELECT 1 FROM public.basubasa_media_cleanup_holds h WHERE h.media_id=${mediaExpr})
    AND NOT EXISTS (SELECT 1 FROM public.basubasa_child_safety_reports c
     WHERE c.content_type=$2 AND c.content_id=content.id AND c.status IN ('urgent','reported','confirmed'))
    AND NOT EXISTS (SELECT 1 FROM public.basubasa_illegal_content_reports il
     WHERE il.target_type=$2 AND il.target_id=content.id AND il.status IN ('received','reviewing','urgent_escalated','escalated_authority'))`;
  const r=await pool.query(sql,[contentId,contentType]);
  if(r.rowCount!==1 || r.rows[0]?.eligible!==true)return {eligible:false,reason:'clearance_required'};
  if(!agePolicy.canAccess(agePolicy.ageState(r.rows[0]),18))return {eligible:false,reason:'verified_adult_required'};
  return {eligible:true,reason:null};
 }catch(e){
  logFailureSafely('api.service','Ad eligibility check error:',e.code||'error');
  return {eligible:false,reason:'check_failed'};
 }
}

// Mark content as ineligible for ads
async function markContentIneligible(pool, contentType, contentId, reason, assessedBy, accountId) {
  const validReasons = new Set([
    'violence','adult_content','hate_speech','drugs','copyright_dispute',
    'spam','misinformation','self_harm','sensitive_topic','low_quality',
    'account_restricted','manual_review','minor_account'
  ]);
  if (!validReasons.has(reason)) return false;
  if (!['post','reel'].includes(contentType) || !UUID.test(contentId)) return false;
  const col = contentType === 'post' ? 'post_id' : 'reel_id';
  try {
    await pool.query(
      `INSERT INTO public.basubasa_ad_eligibility
       (${col}, eligible, ineligibility_reason, assessed_by, assessed_by_account_id)
       VALUES ($1, false, $2, $3, $4)
       ON CONFLICT (${col}) DO UPDATE SET
         eligible = false, ineligibility_reason = $2,
         assessed_by = $3, assessed_by_account_id = $4,
         assessed_at = clock_timestamp()`,
      [contentId, reason, assessedBy, accountId || null]);
    return true;
  } catch (e) {
    logFailureSafely('api.service', 'Mark ineligible error:', e.code || 'error');
    return false;
  }
}

// Auto-flag content from minors as ineligible for ads
async function enforceMinorAdRestrictions(pool, accountId) {
  try {
    const account = await pool.query(
      `SELECT is_minor FROM public.accounts WHERE id = $1`, [accountId]);
    if (!account.rowCount || account.rows[0].is_minor !== true) return;

    // Mark all posts and reels from this minor as ad-ineligible
    await pool.query(
      `INSERT INTO public.basubasa_ad_eligibility (post_id, eligible, ineligibility_reason, assessed_by)
       SELECT id, false, 'minor_account', 'system_rule'
       FROM public.posts WHERE account_id = $1
       ON CONFLICT (post_id) DO UPDATE SET
         eligible = false, ineligibility_reason = 'minor_account',
         assessed_by = 'system_rule', assessed_at = clock_timestamp()`, [accountId]);
    await pool.query(
      `INSERT INTO public.basubasa_ad_eligibility (reel_id, eligible, ineligibility_reason, assessed_by)
       SELECT id, false, 'minor_account', 'system_rule'
       FROM public.reels WHERE account_id = $1
       ON CONFLICT (reel_id) DO UPDATE SET
         eligible = false, ineligibility_reason = 'minor_account',
         assessed_by = 'system_rule', assessed_at = clock_timestamp()`, [accountId]);
  } catch (e) {
    logFailureSafely('api.service', 'Minor ad restriction error:', e.code || 'error');
  }
}

// Creator earnings require every explicit flag, not merely status='active'.
function creatorEligible(m){
 const state=agePolicy.ageState(m);
 return m.account_status==='active'&&m.status==='active'&&
  m.account_deletion_requested_at===null&&m.account_deactivated_at===null&&
  m.monetization_enabled===true&&m.meets_follower_threshold===true&&
  m.meets_content_threshold===true&&m.no_active_strikes===true&&
  m.account_age_eligible===true&&m.parental_consent_required!==true&&
  m.copyright_strikes===0&&Number.isInteger(m.copyright_strike_limit)&&
  m.copyright_strike_limit>0&&agePolicy.canAccess(state,18);
}
async function checkAccountMonetization(pool,accountId){
 if(!UUID.test(accountId))return {eligible:false,status:'invalid_account'};
 try{
  const r=await pool.query(`SELECT m.*,a.status AS account_status,
   a.date_of_birth::text,a.is_minor,a.age_verified_at,a.age_verified_dob::text,a.age_verification_method,
   a.deletion_requested_at AS account_deletion_requested_at,
   a.deactivated_at AS account_deactivated_at,
   EXISTS(SELECT 1 FROM public.basubasa_copyright_strikes cs WHERE cs.account_id=m.account_id
    AND cs.status='active') AS active_strike_exists
   FROM public.basubasa_account_monetization m JOIN public.accounts a ON a.id=m.account_id
   WHERE m.account_id=$1`,[accountId]);
  if(r.rowCount!==1)return {eligible:false,status:'not_enrolled'};
  const m=r.rows[0];
  return {eligible:creatorEligible(m)&&m.active_strike_exists===false,status:m.status,
   copyrightStrikes:m.copyright_strikes,strikeLimit:m.copyright_strike_limit};
 }catch(e){logFailureSafely('api.service','Monetization check error:',e.code||'error');
  return {eligible:false,status:'check_failed'};}
}

// Caller owns BEGIN/COMMIT and the legal decision; errors must abort both.
async function recordCopyrightStrikeInTransaction(client,accountId,caseId){
 if(!client||typeof client.query!=="function"||!UUID.test(accountId)||!UUID.test(caseId))throw new TypeError("Invalid strike scope");
  // Same account lock ordering as creator activation and DOB changes.
  const owner=await client.query('SELECT id FROM public.accounts WHERE id=$1 FOR UPDATE',[accountId]);
  if(owner.rowCount!==1)throw new Error('Account unavailable');
  const recorded=await client.query(`INSERT INTO public.basubasa_copyright_strikes (account_id,case_id)
    VALUES ($1,$2)`,[accountId,caseId]);
  if(recorded.rowCount!==1)throw Error("Copyright strike receipt unavailable");
  const strikes=await client.query(`SELECT COUNT(*)::int AS n FROM public.basubasa_copyright_strikes
    WHERE account_id=$1 AND status='active'`,[accountId]);
  const n=strikes.rows[0]?.n;
  if(strikes.rowCount!==1||!Number.isSafeInteger(n)||n<1)throw Error("Copyright strike count unavailable");
  const eligibility=await client.query(`INSERT INTO public.basubasa_account_monetization
    (account_id,copyright_strikes,no_active_strikes,status,monetization_enabled)
    VALUES($1,$2,false,'suspended',false)
    ON CONFLICT(account_id) DO UPDATE SET copyright_strikes=$2,no_active_strikes=false,
     monetization_enabled=false,
     status=CASE WHEN basubasa_account_monetization.status='banned' THEN 'banned' ELSE 'suspended' END,
     updated_at=clock_timestamp()`,[accountId,n]);
  if(eligibility.rowCount!==1)throw Error("Monetization suspension receipt unavailable");
  return {strikes:n};
}

// Record a copyright strike against an account
async function recordCopyrightStrike(pool,accountId,caseId){
 if(!UUID.test(accountId)||!UUID.test(caseId))return null;
 const client=await pool.connect();let began=false,attempted=false,committed=false,discard;
 try{
  await client.query('BEGIN');began=true;
  const result=await recordCopyrightStrikeInTransaction(client,accountId,caseId);
  attempted=true;await client.query('COMMIT');committed=true;
  return result;
 }catch(e){if(!began||(attempted&&!committed))discard=e;
  if(began&&!attempted){try{await client.query('ROLLBACK');}catch(err){discard=err;}}
  logFailureSafely('api.service','Copyright strike failed:',e.code||'error');
  return null;
 }finally{client.release(discard);}
}

module.exports = Object.freeze({
  checkAdEligibility,
  markContentIneligible,
  enforceMinorAdRestrictions,
  checkAccountMonetization,
  creatorEligible,
  recordCopyrightStrike,
  recordCopyrightStrikeInTransaction
});
