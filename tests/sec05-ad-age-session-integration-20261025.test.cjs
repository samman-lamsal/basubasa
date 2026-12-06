'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const ads=require('../backend/services/adSafetyService'),age=require('../backend/services/agePolicy');
const id='11111111-1111-4111-8111-111111111111',sid='22222222-2222-4222-8222-222222222222';
const adult={eligible:true,date_of_birth:'1990-01-01',is_minor:false,age_verified_dob:'1990-01-01',age_verified_at:'2026-01-01',age_verification_method:'trusted_manual_review_v1'};
test('explicit ad clearance cannot authorize unknown, unverified, sticky-minor or mismatched age',async()=>{
  for(const change of [{date_of_birth:null},{age_verified_at:null},{is_minor:true},{age_verified_dob:'1991-01-01'},
    {age_verification_method:'self_report'},{age_verified_at:'2099-01-01'},{date_of_birth:'2015-01-01',age_verified_dob:'2015-01-01'}]){
    const r=await ads.checkAdEligibility({query:async()=>({rowCount:1,rows:[{...adult,...change}]})},'post',id);
    assert.equal(r.eligible,false);assert.equal(r.reason,'verified_adult_required');
  }
});
test('verified adult still requires explicit safety clearance; missing clearance stays denied',async()=>{
  for(const type of ['post','reel']){
    const r=await ads.checkAdEligibility({query:async sql=>{assert.match(sql,/owner\.deletion_requested_at IS NULL/);assert.match(sql,/owner\.age_verified_dob::text/);return {rowCount:1,rows:[adult]};}},type,id);
    assert.equal(r.eligible,true);
    assert.equal((await ads.checkAdEligibility({query:async()=>({rowCount:0,rows:[]})},type,id)).eligible,false);
  }
});
test('DOB transaction binds and locks session before writing, rollback once on denied lock',async()=>{
  const calls=[],released=[];
  const client={query:async(sql,args)=>{calls.push(sql);
    if(sql.includes('SEC05_AGE_LOCK')){
      assert.deepEqual(args,[id,1]);assert.match(sql,/FOR UPDATE OF a/);
      assert.doesNotMatch(sql,/public\.sessions/);
      return {rowCount:0,rows:[]};
    }return {rowCount:0,rows:[]};},release:e=>released.push(e)};
  await assert.rejects(age.updateDeclaredDob({connect:async()=>client},{id,sessionId:sid,authVersion:1},'1990-01-01'),{status:401});
  assert.equal(calls.filter(s=>s==='ROLLBACK').length,1);assert(!calls.includes('COMMIT'));assert(!calls.some(s=>s.includes('SEC05_AGE_WRITE')));assert.equal(released.length,1);
});

test('DOB account lock succeeds but denied narrow session gateway rolls back before write',async()=>{
  const calls=[];
  const c={query:async(sql,args)=>{
    calls.push(sql);
    if(sql.includes('SEC05_AGE_LOCK'))return {rowCount:1,rows:[{date_of_birth:null,is_minor:null,today:'2026-10-25',observed_at:'2026-10-25T00:00:00.000Z'}]};
    if(sql.includes('SEC05_SESSION_FENCE')){
      assert.deepEqual(args,[sid,id]);return {rowCount:0,rows:[]};
    }
    return {rowCount:1,rows:[]};
  },release:()=>{}};
  await assert.rejects(age.updateDeclaredDob({connect:async()=>c},{id,sessionId:sid,authVersion:1},'1990-01-01'),{status:401});
  assert.ok(calls.some(q=>q.includes('SEC05_SESSION_FENCE')));
  assert.equal(calls.filter(q=>q==='ROLLBACK').length,1);
  assert.equal(calls.some(q=>q.includes('SEC05_AGE_WRITE')),false);
  assert.equal(calls.includes('COMMIT'),false);
});
