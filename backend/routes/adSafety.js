'use strict';
const {logError:logFailureSafely}=require('../services/safeErrorLog');

const express=require('express');
const pool=require('../db');
const requireAuth=require('../middleware/auth');
const requireModerator=require('../middleware/requireModerator');
const requireAdmin=require('../middleware/requireAdmin');
const {checkAdEligibility,markContentIneligible,checkAccountMonetization,creatorEligible}=require('../services/adSafetyService');
const {signedRead}=require('../services/readCapability');
const router=express.Router();

router.use((req,res,next)=>{
  res.set({'Cache-Control':'private, no-store','Vary':'Authorization','X-Content-Type-Options':'nosniff'});
  next();
});

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const validId=v=>typeof v==='string'&&UUID.test(v);
const reply=(res,code,error)=>res.status(code).json({success:false,error});

// ============================================================================
// PUBLIC: Check content ad eligibility (used by ad-serving frontends)
// ============================================================================
router.get('/eligibility/:contentType/:contentId',async(req,res)=>{
  const {contentType,contentId}=req.params;
  if(!['post','reel'].includes(contentType))return reply(res,400,'Invalid content type');
  if(!validId(contentId))return reply(res,400,'Invalid content ID');
  try{
    const result=await checkAdEligibility(pool,contentType,contentId);
    return res.json({success:true,...result});
  }catch(e){
    logFailureSafely('api.route','Ad eligibility check error:',e.code||'error');
    return reply(res,500,'Could not check eligibility');
  }
});

// ============================================================================
// AUTHENTICATED: View own monetization status
// ============================================================================
router.get('/monetization/status',requireAuth,async(req,res)=>{
  try{
    const result=await checkAccountMonetization(pool,req.user.id);
    return res.json({success:true,...result});
  }catch(e){
    logFailureSafely('api.route','Monetization status error:',e.code||'error');
    return reply(res,500,'Could not check monetization status');
  }
});

// ============================================================================
// MODERATOR: Flag content as ad-ineligible
// ============================================================================
const mod=express.Router();
mod.use(requireAuth,requireModerator);
router.use('/moderation',mod);

mod.post('/flag/:contentType/:contentId',async(req,res)=>{
  const {contentType,contentId}=req.params;
  const {reason}=req.body||{};
  if(!['post','reel'].includes(contentType))return reply(res,400,'Invalid content type');
  if(!validId(contentId))return reply(res,400,'Invalid content ID');
  const validReasons=new Set([
    'violence','adult_content','hate_speech','drugs','copyright_dispute',
    'spam','misinformation','self_harm','sensitive_topic','low_quality',
    'account_restricted','manual_review','minor_account'
  ]);
  if(!validReasons.has(reason))return reply(res,400,'Invalid ineligibility reason');
  try{
    const ok=await markContentIneligible(pool,contentType,contentId,reason,'moderator',req.moderator.accountId);
    if(!ok)return reply(res,500,'Could not flag content');
    return res.json({success:true,contentType,contentId,eligible:false,reason});
  }catch(e){
    logFailureSafely('api.route','Ad flag error:',e.code||'error');
    return reply(res,500,'Could not flag content');
  }
});

// Restore content ad eligibility
// Deliberately unavailable until a reviewed clearance workflow also checks
// media moderation/independent legal and copyright holds at transaction time.
mod.post('/unflag/:contentType/:contentId',(req,res)=>{
 return reply(res,409,'Ad reapproval requires reviewed hold-aware workflow');
});

// ============================================================================
// ADMIN: Manage account monetization
// ============================================================================
const admin=express.Router();
admin.use(requireAuth,requireAdmin);
router.use('/admin',admin);

admin.get('/monetization',async(req,res)=>{
  const status=typeof req.query.status==='string'?req.query.status:'all';
  if(!['ineligible','eligible','active','suspended','banned','all'].includes(status)){
    return reply(res,400,'Invalid status');
  }
  try{
    const r=await pool.query(
      `SELECT m.account_id AS "accountId",m.status,m.monetization_enabled AS "enabled",
       m.copyright_strikes AS "copyrightStrikes",m.copyright_strike_limit AS "strikeLimit",
       m.updated_at AS "updatedAt"
       FROM public.basubasa_account_monetization m
       WHERE ($1='all' OR m.status=$1)
       ORDER BY m.updated_at DESC LIMIT 100`,[status]);
    return res.json({success:true,accounts:r.rows});
  }catch(e){
    logFailureSafely('api.route','Admin monetization list error:',e.code||'error');
    return reply(res,500,'Could not load monetization data');
  }
});

admin.post('/monetization/:accountId/:action',async(req,res)=>{
 const {accountId,action}=req.params;
 if(!validId(accountId))return reply(res,400,'Invalid account ID');
 if(!['activate','suspend','ban','reset-strikes'].includes(action))return reply(res,404,'Action not found');
 if(req.admin?.accountId!==req.user?.id||!validId(req.user?.sessionId))
  return reply(res,401,'Session-bound administrator required');
 let client,began=false,attempted=false,committed=false,discard;
 try{
  client=await pool.connect();await client.query('BEGIN');began=true;
  await client.query("SET LOCAL lock_timeout='3s'");
  // Serialize role revocation with approval; require a live signed session.
  const adminState=await client.query(`SELECT id FROM public.accounts WHERE id=$1
    AND role='admin' AND status='active' FOR UPDATE`,[req.user.id]);
  if(adminState.rowCount!==1||
     (await signedRead(client,{user:req.user,operation:'account'})).outcome!=='ok'){
    await client.query('ROLLBACK');began=false;
    return reply(res,403,'Administrator authorization expired');
  }
  const target=await client.query(`SELECT id,status AS account_status,date_of_birth::text,
    age_verified_dob::text,age_verified_at,age_verification_method,is_minor
    FROM public.accounts WHERE id=$1 FOR UPDATE`,[accountId]);
  if(target.rowCount!==1){await client.query('ROLLBACK');began=false;
    return reply(res,404,'Account not found');}
  if(action==='reset-strikes'){
    await client.query(`UPDATE public.basubasa_copyright_strikes SET status='reversed',
      reversed_at=clock_timestamp(),reversed_reason='admin_reset'
      WHERE account_id=$1 AND status='active'`,[accountId]);
    await client.query(`UPDATE public.basubasa_account_monetization SET
      copyright_strikes=0,no_active_strikes=true,updated_at=clock_timestamp()
      WHERE account_id=$1`,[accountId]);
  }else if(action==='activate'){
    const m=await client.query(`SELECT * FROM public.basubasa_account_monetization
      WHERE account_id=$1 FOR UPDATE`,[accountId]);
    if(m.rowCount!==1||!['eligible','active'].includes(m.rows[0].status)){
      await client.query('ROLLBACK');began=false;
      return reply(res,403,'Creator onboarding and eligibility review required');
    }
    const activeStrike=await client.query(`SELECT 1 FROM public.basubasa_copyright_strikes
      WHERE account_id=$1 AND status='active' LIMIT 1`,[accountId]);
    if(activeStrike.rowCount||!creatorEligible({...m.rows[0],...target.rows[0],status:'active'})){
      await client.query('ROLLBACK');began=false;
      return reply(res,403,'Creator monetization conditions not met');
    }
    const updated=await client.query(`UPDATE public.basubasa_account_monetization
      SET status='active',reviewed_at=clock_timestamp(),reviewed_by_account_id=$2,
       updated_at=clock_timestamp() WHERE account_id=$1 RETURNING account_id`,
       [accountId,req.admin.accountId]);
    if(updated.rowCount!==1)throw new Error('Creator activation not committed');
  }else{
    await client.query(`INSERT INTO public.basubasa_account_monetization
      (account_id,status,monetization_enabled,reviewed_at,reviewed_by_account_id)
      VALUES($1,$2,false,clock_timestamp(),$3)
      ON CONFLICT(account_id) DO UPDATE SET status=$2,monetization_enabled=false,
       reviewed_at=clock_timestamp(),reviewed_by_account_id=$3,updated_at=clock_timestamp()`,
       [accountId,action==='ban'?'banned':'suspended',req.admin.accountId]);
  }
  if((await signedRead(client,{user:req.user,operation:'account'})).outcome!=='ok')
    throw new Error('Admin session revoked before approval');
  attempted=true;await client.query('COMMIT');committed=true;
  return res.json({success:true,accountId,action});
 }catch(e){if(!began||(attempted&&!committed))discard=e;
  if(began&&!attempted&&client){try{await client.query('ROLLBACK');}catch(err){discard=err;}}
  logFailureSafely('api.route','Admin monetization action error:',e.code||'error');
  return reply(res,500,'Could not update monetization');
 }finally{if(client)client.release(discard);}
});

module.exports=router;
