'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),Module=require('node:module');
const actor={id:'12345678-1234-4234-8234-123456789abc',sessionId:'12345678-1234-4234-8234-123456789abd',authVersion:1};
let outcome='ok';
const realLoad=Module._load;
let policy,ads,child;
try{
 Module._load=function(request,parent,isMain){
  if(request==='./readCapability')return {signedRead:async()=>({outcome})};
  if(request==='./safeErrorLog')return {logError:()=>{}};
  return realLoad.apply(this,arguments);
 };
 policy=require('../backend/services/agePolicy');
 ads=require('../backend/services/adSafetyService');
 child=require('../backend/services/childSafetyService');
}finally{Module._load=realLoad;}
const timestamp='2026-10-24T00:00:00.000Z';
const goodRow={date_of_birth:'1996-10-24',is_minor:false,age_verified_dob:'1996-10-24',
 age_verified_at:'2026-10-23T00:00:00.000Z',age_verification_method:'trusted_manual_review_v1'};
const now=new Date(timestamp);
function fakePool(opts={}){
 const state={queries:[],released:[],begins:0,rollbacks:0,commits:0};
 const row={date_of_birth:null,is_minor:null,age_verified_dob:null,age_verified_at:null,
  age_verification_method:null,today:'2026-10-24',observed_at:timestamp,...opts.row};
 const client={
  async query(sql,args){
   state.queries.push({sql,args});
   if(sql==='BEGIN'){state.begins++;if(opts.failBegin)throw Error('begin failed');return {rowCount:0,rows:[]};}
   if(sql==='ROLLBACK'){state.rollbacks++;if(opts.failRollback)throw Error('rollback failed');return {rowCount:0,rows:[]};}
   if(sql==='COMMIT'){state.commits++;if(opts.failCommit)throw Error('ack lost');return {rowCount:0,rows:[]};}
   if(sql.includes('SEC05_AGE_LOCK'))return {rowCount:opts.missing?0:1,rows:opts.missing?[]:[row]};
   if(sql.includes('SEC05_AGE_WRITE'))return {rowCount:1,rows:[{id:actor.id}]};
   if(sql.includes('SEC05_MINOR_INVENTORY')&&opts.failMinor)throw Error('minor inventory failure');
   if(sql.includes('SEC05_EARNINGS_RESTRICT')&&opts.failMoney)throw Error('earnings disable failure');
   return {rowCount:1,rows:[{}]};
  },release(err){state.released.push(err)}
 };
 return {pool:{connect:async()=>client},state};
}
test('strict UTC calendar parser accepts leap day, rejects normalized and malformed dates',()=>{
 assert.equal(policy.calendarDate('2024-02-29'),'2024-02-29');
 for(const d of ['2025-02-29','2026-13-01','2026-10-1','1900-02-29','2026-00-01',42])
  assert.equal(policy.calendarDate(d),null);
});
test('completed age uses anniversary and does not grant adult status prematurely',()=>{
 assert.equal(policy.years('2008-10-25','2026-10-24'),17);
 assert.equal(policy.years('2008-10-24','2026-10-24'),18);
 assert.equal(policy.years('2008-10-23','2026-10-24'),18);
});
test('unknown age permits ONLY explicitly neutral features',()=>{
 const missing={known:false,minor:null,verified:false,age:null};
 assert.equal(policy.canAccess(missing,0),true);
 assert.equal(policy.canAccess(missing,13),false);
 assert.equal(policy.canAccess(missing,18),false);
 assert.equal(policy.canAccess(missing,-1),false);
 assert.equal(policy.canAccess(missing,18.5),false);
});
test('verified DOB must bind exactly with allowlisted method and timestamp',()=>{
 assert.equal(policy.ageState(goodRow,now).verified,true);
 assert.equal(policy.canAccess(policy.ageState(goodRow,now),18),true);
 for(const row of [
  {...goodRow,age_verified_dob:'1995-10-24'},
  {...goodRow,age_verification_method:'email'},
  {...goodRow,age_verified_at:'2030-01-01T00:00:00.000Z'},
  {...goodRow,age_verified_at:null},
  {...goodRow,age_verified_dob:null},
 ])assert.equal(policy.ageState(row,now).verified,false);
});
test('sticky minor flag denies adult restricted features even with 30-year DOB',()=>{
 const state=policy.ageState({...goodRow,is_minor:true},now);
 assert.equal(state.minor,true);
 assert.equal(policy.canAccess(state,18),false);
});
test('unbound legacy DOB setter never writes',async()=>{
 assert.match(await child.setDateOfBirth(),/session-bound/);
 assert.equal(child.checkAgeGatedAccess({known:false},18),false);
 assert.equal(child.checkAgeGatedAccess({known:false},0),true);
});
test('DOB input and session must validate before connecting',async()=>{
 const {pool,state}=fakePool();
 await assert.rejects(policy.updateDeclaredDob(pool,{},'1996-10-24'),{status:401});
 await assert.rejects(policy.updateDeclaredDob(pool,actor,'2026-02-30'),{status:400});
 assert.equal(state.queries.length,0);
});
test('first adult declaration writes no verifier columns and disables earnings',async()=>{
 outcome='ok';const {pool,state}=fakePool();
 const v=await policy.updateDeclaredDob(pool,actor,'1996-10-24');
 assert.deepEqual(v,{dateOfBirth:'1996-10-24',isMinor:false,isAgeVerified:false});
 assert.equal(state.begins,1);assert.equal(state.commits,1);assert.equal(state.rollbacks,0);
 assert.equal(state.released.length,1);assert.equal(state.released[0],undefined);
 const sql=state.queries.find(q=>q.sql.includes('SEC05_AGE_WRITE')).sql;
 for(const field of ['age_verified_at','age_verified_dob','age_verification_method'])
  assert.equal(new RegExp('SET[^;]*'+field).test(sql),false);
 assert.equal(state.queries.filter(q=>q.sql.includes('SEC05_EARNINGS_RESTRICT')).length,1);
 assert.equal(state.queries.filter(q=>q.sql.includes('SEC05_MINOR_INVENTORY')).length,0);
});
test('first minor declaration runs both inventory restrictions before commit',async()=>{
 outcome='ok';const {pool,state}=fakePool();
 const v=await policy.updateDeclaredDob(pool,actor,'2009-10-24');
 assert.equal(v.isMinor,true);
 assert.equal(state.queries.filter(q=>q.sql.includes('SEC05_MINOR_INVENTORY')).length,2);
 assert.equal(state.queries.filter(q=>q.sql.includes('SEC05_EARNINGS_RESTRICT')).length,1);
 assert.equal(state.commits,1);
});
test('contradictory DOB fails without UPDATE and with rollback',async()=>{
 outcome='ok';const {pool,state}=fakePool({row:{date_of_birth:'1996-10-23'}});
 await assert.rejects(policy.updateDeclaredDob(pool,actor,'1996-10-24'),{status:409});
 assert.equal(state.rollbacks,1);assert.equal(state.commits,0);
 assert.equal(state.queries.filter(q=>q.sql.includes('SEC05_AGE_WRITE')).length,0);
});
test('revoked signed session fails under lock before mutation',async()=>{
 outcome='invalid';const {pool,state}=fakePool();
 await assert.rejects(policy.updateDeclaredDob(pool,actor,'1996-10-24'),{status:401});
 assert.equal(state.queries.filter(q=>q.sql.includes('SEC05_AGE_WRITE')).length,0);
 assert.equal(state.rollbacks,1);
 outcome='ok';
});
test('minor enforcement failure rolls back instead of partial success',async()=>{
 const {pool,state}=fakePool({failMinor:true});
 await assert.rejects(policy.updateDeclaredDob(pool,actor,'2009-10-24'),/minor inventory failure/);
 assert.equal(state.rollbacks,1);assert.equal(state.commits,0);
});
test('earnings disable failure rolls back DOB update',async()=>{
 const {pool,state}=fakePool({failMoney:true});
 await assert.rejects(policy.updateDeclaredDob(pool,actor,'1996-10-24'),/earnings disable failure/);
 assert.equal(state.rollbacks,1);assert.equal(state.commits,0);
});
test('COMMIT acknowledgement loss is not retried and releases poisoned connection',async()=>{
 const {pool,state}=fakePool({failCommit:true});
 await assert.rejects(policy.updateDeclaredDob(pool,actor,'1996-10-24'),/ack lost/);
 assert.equal(state.commits,1);assert.equal(state.rollbacks,0);
 assert.equal(state.released.length,1);assert.match(state.released[0].message,/ack lost/);
});
test('failed BEGIN avoids ROLLBACK and discards client',async()=>{
 const {pool,state}=fakePool({failBegin:true});
 await assert.rejects(policy.updateDeclaredDob(pool,actor,'1996-10-24'),/begin failed/);
 assert.equal(state.rollbacks,0);assert.equal(state.released.length,1);
 assert.match(state.released[0].message,/begin failed/);
});
test('failed ROLLBACK preserves original error and discards connection',async()=>{
 const {pool,state}=fakePool({failMinor:true,failRollback:true});
 await assert.rejects(policy.updateDeclaredDob(pool,actor,'2009-10-24'),/minor inventory failure/);
 assert.equal(state.rollbacks,1);assert.equal(state.released.length,1);
 assert.match(state.released[0].message,/rollback failed/);
});
function monet(overrides={}){return {...goodRow,account_status:'active',status:'active',monetization_enabled:true,
 meets_follower_threshold:true,meets_content_threshold:true,no_active_strikes:true,account_age_eligible:true,
 parental_consent_required:false,copyright_strikes:0,copyright_strike_limit:3,
 account_deletion_requested_at:null,account_deactivated_at:null,...overrides};}
test('creator policy approves fully reviewed eligible adult only',()=>{
 assert.equal(ads.creatorEligible(monet()),true);
 for(const bad of [{status:'banned'},{account_status:'restricted'},{monetization_enabled:false},
 {meets_follower_threshold:false},{meets_content_threshold:false},{no_active_strikes:false},
 {account_age_eligible:false},{parental_consent_required:true},
 {copyright_strikes:1},{copyright_strike_limit:0},{age_verified_dob:null},
 {is_minor:true},{age_verification_method:'self_declared'}])
  assert.equal(ads.creatorEligible(monet(bad)),false,JSON.stringify(bad));
});
test('missing monetization account stays ineligible',async()=>{
 const r=await ads.checkAccountMonetization({query:async()=>({rowCount:0,rows:[]})},actor.id);
 assert.equal(r.eligible,false);
});
test('account status endpoint requires no active DB copyright strikes',async()=>{
 const pool={query:async()=>({rowCount:1,rows:[{...monet(),active_strike_exists:true}]})};
 assert.equal((await ads.checkAccountMonetization(pool,actor.id)).eligible,false);
});
test('ad inventory fails closed if no explicit moderation clearance exists',async()=>{
 const pool={query:async()=>({rowCount:0,rows:[]})};
 const r=await ads.checkAdEligibility(pool,'post',actor.id);
 assert.deepEqual(r,{eligible:false,reason:'clearance_required'});
});
test('ad inventory SQL requires published approved media and excludes active holds/reports',async()=>{
 let q;await ads.checkAdEligibility({query:async(sql)=>{q=sql;return {rowCount:0,rows:[]}}},'reel',actor.id);
 assert.match(q,/public_delivery_approved_at IS NOT NULL/);
 assert.match(q,/media_cleanup_holds/);
 assert.match(q,/basubasa_illegal_content_reports/);
 assert.match(q,/assessed_by='moderator'/);
});
test('ad eligibility SQL failure remains ineligible',async()=>{
 const r=await ads.checkAdEligibility({query:async()=>{throw Error('no table')}},'reel',actor.id);
 assert.equal(r.eligible,false);
 assert.equal(r.reason,'check_failed');
});
