'use strict';
// SEC-05: self-declared age is not independently verified age.
// Only a separately authorized verifier may write attestation columns.
const {signedRead}=require('./readCapability');
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const VERIFIED_METHODS=Object.freeze(['trusted_manual_review_v1']);
function fail(code,status,message){return Object.assign(new Error(message),{code,status});}
function calendarDate(s){
 if(typeof s!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(s))return null;
 const d=new Date(s+'T00:00:00.000Z');
 return Number.isFinite(d.getTime())&&d.toISOString().slice(0,10)===s?s:null;
}
function years(dob,today){
 if(!calendarDate(dob)||!calendarDate(today)||dob>today)return null;
 return Number(today.slice(0,4))-Number(dob.slice(0,4))-(today.slice(5)<dob.slice(5)?1:0);
}
function ageState(row,now=new Date()){
 const today=now.toISOString().slice(0,10),dob=calendarDate(row?.date_of_birth),age=years(dob,today);
 if(age===null||age>120)return {known:false,minor:null,verified:false,age:null};
 const stamp=row?.age_verified_at instanceof Date?row.age_verified_at.getTime():Date.parse(row?.age_verified_at);
 const verified=row.age_verified_dob===dob&&Number.isFinite(stamp)&&stamp<=now.getTime()&&
  VERIFIED_METHODS.includes(row.age_verification_method);
 return {known:true,minor:age<18||row.is_minor===true,verified,age};
}
function canAccess(state,requiredAge){
 if(!Number.isInteger(requiredAge)||requiredAge<0||requiredAge>120)return false;
 if(requiredAge===0)return true; // Age-neutral features are unaffected.
 if(!state||state.known!==true||state.verified!==true||!Number.isInteger(state.age))return false;
 if(state.age<requiredAge)return false;
 return !(requiredAge>=18&&state.minor!==false);
}
async function updateDeclaredDob(pool,actor,dob){
 if(!actor||!UUID.test(actor.id)||!UUID.test(actor.sessionId)||!Number.isSafeInteger(actor.authVersion)||actor.authVersion<0)
  throw fail('AGE_AUTH_REQUIRED',401,'Session-bound authentication required');
 if(!calendarDate(dob))throw fail('AGE_INVALID_DOB',400,'Invalid calendar date');
 const c=await pool.connect();let began=false,commitAttempted=false,committed=false,discard,original;
 try{
  await c.query('BEGIN');began=true;
  await c.query("SET LOCAL lock_timeout='3s'");
  const locked=await c.query(`/* SEC05_AGE_LOCK */ SELECT a.date_of_birth::text,a.is_minor,a.age_verified_at,
   a.age_verified_dob::text,a.age_verification_method,
   (clock_timestamp() AT TIME ZONE 'UTC')::date::text AS today,
   clock_timestamp() AS observed_at
   FROM public.accounts a
   WHERE a.id=$1 AND a.auth_version=$2 AND a.status IN ('active','restricted')
   AND a.account_type IN ('normal','anonymous') AND a.email_verified_at IS NOT NULL
   AND a.deletion_requested_at IS NULL AND a.deactivated_at IS NULL
   FOR UPDATE OF a`,[actor.id,actor.authVersion]);
  if(locked.rowCount!==1)throw fail('AGE_AUTH_REQUIRED',401,'Account no longer authorized');
  // Retain the session row lock until COMMIT. This gateway checks exact
  // account/session binding, revocation and wall-clock expiry under FOR SHARE.
  const session=await c.query(`/* SEC05_SESSION_FENCE */
   SELECT id FROM public.basubasa_lock_session_for_share($1::uuid,$2::uuid)`,
   [actor.sessionId,actor.id]);
  if(session.rowCount!==1)throw fail('AGE_AUTH_REQUIRED',401,'Session no longer authorized');
  if((await signedRead(c,{user:actor,operation:'account'})).outcome!=='ok')
   throw fail('AGE_AUTH_REQUIRED',401,'Session expired');
  const prior=locked.rows[0],age=years(dob,prior.today);
  // D33: V1 is 18+ worldwide. Invalid or future dates are refused; an under-18 declaration closes the account below.
  if(age===null||age>120)throw fail('AGE_INVALID_DOB',400,'Invalid date of birth');
  if(prior.date_of_birth!==null&&prior.date_of_birth!==dob)
   throw fail('AGE_CORRECTION_REVIEW_REQUIRED',409,'DOB correction requires verified review');
  if(age<18){
   // D33: confirmed under 18 -> the account cannot remain active in V1. It enters the standard deletion pipeline
   // (pending_deletion; erasure after the grace period subject to legal/safety holds); all sessions are revoked.
   const closed=await c.query(`/* D33_UNDERAGE_CLOSE */ UPDATE public.accounts
    SET date_of_birth=$2::date,is_minor=true,status='pending_deletion',deletion_requested_at=NOW(),
        deactivated_at=NULL,auth_version=auth_version+1,updated_at=NOW()
    WHERE id=$1 AND (date_of_birth IS NULL OR date_of_birth=$2::date) RETURNING id`,[actor.id,dob]);
   if(closed.rowCount!==1)throw fail('AGE_CONCURRENT_CHANGE',409,'Age declaration changed');
   await c.query('/* D33_UNDERAGE_SESSIONS */ DELETE FROM public.sessions WHERE account_id=$1',[actor.id]);
   commitAttempted=true;await c.query('COMMIT');committed=true;
   return {dateOfBirth:null,isMinor:true,isAgeVerified:false,accountClosed:true};
  }
  const minor=age<18||prior.is_minor===true;
  // Never update age_verified_at / age_verified_dob / age_verification_method here.
  const result=await c.query(`/* SEC05_AGE_WRITE */ UPDATE public.accounts
   SET date_of_birth=$2::date,is_minor=$3
   WHERE id=$1 AND (date_of_birth IS NULL OR date_of_birth=$2::date) RETURNING id`,
   [actor.id,dob,minor]);
  if(result.rowCount!==1)throw fail('AGE_CONCURRENT_CHANGE',409,'Age declaration changed');
  if(minor){
   for(const [table,col] of [['posts','post_id'],['reels','reel_id']]){
    await c.query(`/* SEC05_MINOR_INVENTORY */ INSERT INTO public.basubasa_ad_eligibility
     (${col},eligible,ineligibility_reason,assessed_by)
     SELECT id,false,'minor_account','system_rule' FROM public.${table} WHERE account_id=$1
     ON CONFLICT (${col}) DO UPDATE SET eligible=false,
      ineligibility_reason=COALESCE(basubasa_ad_eligibility.ineligibility_reason,'minor_account'),
      assessed_at=clock_timestamp()`,[actor.id]);
   }
  }
  // A declaration alone never enables earnings. Existing sanctions remain sticky.
  const state=ageState({...prior,date_of_birth:dob,is_minor:minor},new Date(prior.observed_at));
  if(!canAccess(state,18)){
   await c.query(`/* SEC05_EARNINGS_RESTRICT */ INSERT INTO public.basubasa_account_monetization
    (account_id,status,monetization_enabled,account_age_eligible,parental_consent_required)
    VALUES($1,'ineligible',false,false,$2)
    ON CONFLICT(account_id) DO UPDATE SET monetization_enabled=false,account_age_eligible=false,
     parental_consent_required=basubasa_account_monetization.parental_consent_required OR EXCLUDED.parental_consent_required,
     status=CASE WHEN basubasa_account_monetization.status IN ('banned','suspended')
      THEN basubasa_account_monetization.status ELSE 'ineligible' END,
     updated_at=clock_timestamp()`,[actor.id,minor]);
  }
  if((await signedRead(c,{user:actor,operation:'account'})).outcome!=='ok')
   throw fail('AGE_AUTH_REQUIRED',401,'Session expired');
  const response={dateOfBirth:dob,isMinor:minor,isAgeVerified:state.verified};
  commitAttempted=true;await c.query('COMMIT');committed=true;return response;
 }catch(e){original=e;
  if(!began||(commitAttempted&&!committed))discard=e;
  if(began&&!commitAttempted){try{await c.query('ROLLBACK');}catch(rollbackError){discard=rollbackError;}}
  throw e;
 }finally{try{c.release(discard);}catch(releaseError){if(!original)throw releaseError;}}
}
module.exports=Object.freeze({calendarDate,years,ageState,canAccess,updateDeclaredDob});
