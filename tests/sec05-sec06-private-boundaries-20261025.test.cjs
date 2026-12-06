'use strict';
// Synthetic offline regression only. No database, storage, or production connections.
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const ROOT=path.resolve(__dirname,'..');
const id='11111111-1111-4111-8111-111111111111';
const sid='22222222-2222-4222-8222-222222222222';
const did='33333333-3333-4333-8333-333333333333';
const user={id,sessionId:sid,authVersion:4};
function load(rel,deps){
  const src=fs.readFileSync(path.join(ROOT,'backend/services',rel),'utf8');
  const m={exports:{}};
  vm.runInNewContext('(function(require,module,exports,Buffer){'+src+'\n})',{}, {filename:rel})((name)=>{
    assert.ok(Object.hasOwn(deps,name),'Unmocked import: '+name);
    return deps[name];
  },m,m.exports,Buffer);
  return m.exports;
}
function adminFixture(requestType='access', action='complete', decrypted=Buffer.from('private export bytes')){
 const calls=[],releases=[];
 const client={query:async(sql)=>{
   calls.push(sql);
   if(sql.includes('FROM public.accounts')) return {rowCount:1,rows:[{id,role:'admin',status:'active',auth_version:4,email_verified_at:'yes'}]};
   if(sql.includes('FROM public.sessions')) return {rowCount:1,rows:[{id:sid}]};
   if(sql.includes('FROM public.basubasa_data_subject_requests')) return {rowCount:1,rows:[{id:did,account_id:id,request_type:requestType,status:'pending'}]};
   if(sql.includes('FROM public.basubasa_dsr_export_artifacts'))return {rowCount:1,rows:[{encrypted_payload:Buffer.alloc(5)}]};
   return {rowCount:1,rows:[]};
 },release:e=>releases.push(e)};
 const deps={'./accountScopedCoordination':{acquireAccountScopedLocks:async()=>{}},
  './readCapability':{signedRead:async()=>({outcome:'ok',account:{auth_version:4,status:'active',email_verified_at:'yes'}})},
  './adminMutationAuthorization':{lockAdminSession:async()=>{}},
  './dsrExportEnvelope':{openExport:()=>decrypted}};
 const m=load('privacyDsrAdminMutation.js',deps);
 const opts={pool:{connect:async()=>client},user,requestId:did,action,note:'Detailed reviewed denial reason',
   accountLocks:async()=>{},capabilityRead:deps['./readCapability'].signedRead,
   openArtifact:deps['./dsrExportEnvelope'].openExport};
 return {calls,releases,run:(overrides={})=>m.processDsrAdminMutation({...opts,...overrides}),opts};
}
test('SEC06 verification clears private plaintext after successful access completion',async()=>{
 const bytes=Buffer.from('do not retain me'); const h=adminFixture('access','complete',bytes);
 const r=await h.run();assert.equal(r.status,'completed');
 assert.ok(bytes.every(b=>b===0),'decrypted bytes retained');
 assert.equal(h.calls.filter(s=>s==='COMMIT').length,1);
 assert.equal(h.releases.length,1);assert.equal(h.releases[0],undefined);
});
test('SEC06 verification rejects invalid plaintext and rolls back',async()=>{
 const h=adminFixture('access','complete','not-a-buffer');
 await assert.rejects(h.run(),e=>e.status===409);
 assert.ok(h.calls.includes('ROLLBACK'));assert.ok(!h.calls.includes('COMMIT'));
});
test('SEC06 deny requires a valid review note before database connection',async()=>{
 let connected=false;const h=adminFixture('erasure','deny');
 for(const note of [undefined,{},'short',' ', 'x'.repeat(2001)]){
   await assert.rejects(h.run({...h.opts,note,pool:{connect:async()=>{connected=true;throw Error('connected');}}}),()=>true);
 }
 assert.equal(connected,false);
});
test('SEC05 creator state denies pending deletion and deactivation',()=>{
 const age={ageState:()=>({known:true,verified:true,minor:false,age:30}),canAccess:()=>true};
 const m=load('adSafetyService.js',{'./safeErrorLog':{logError:()=>{}},'./agePolicy':age});
 const good={account_status:'active',status:'active',monetization_enabled:true,meets_follower_threshold:true,
   meets_content_threshold:true,no_active_strikes:true,account_age_eligible:true,parental_consent_required:false,
   copyright_strikes:0,copyright_strike_limit:3,account_deletion_requested_at:null,account_deactivated_at:null};
 assert.equal(m.creatorEligible(good),true);
 assert.equal(m.creatorEligible({...good,account_deletion_requested_at:undefined}),false);
 assert.equal(m.creatorEligible({...good,account_deactivated_at:undefined}),false);
 assert.equal(m.creatorEligible({...good,account_deletion_requested_at:'2026-10-25'}),false);
 assert.equal(m.creatorEligible({...good,account_deactivated_at:'2026-10-25'}),false);
});
test('SEC05 monetization DB projection includes account lifecycle and denies pending deletion',async()=>{
 const age={ageState:()=>({known:true,verified:true,minor:false,age:30}),canAccess:()=>true};
 const m=load('adSafetyService.js',{'./safeErrorLog':{logError:()=>{}},'./agePolicy':age});
 let sqlText='';const row={account_status:'active',status:'active',monetization_enabled:true,meets_follower_threshold:true,
   meets_content_threshold:true,no_active_strikes:true,account_age_eligible:true,parental_consent_required:false,
   copyright_strikes:0,copyright_strike_limit:3,account_deletion_requested_at:new Date(),account_deactivated_at:null,active_strike_exists:false};
 const result=await m.checkAccountMonetization({query:async(sql)=>{sqlText=sql;return {rowCount:1,rows:[row]};}},id);
 assert.equal(result.eligible,false);
 assert.match(sqlText,/a\.deletion_requested_at AS account_deletion_requested_at/);
 assert.match(sqlText,/a\.deactivated_at AS account_deactivated_at/);
});
test('SEC05 ad marking rejects invalid content type before database write',async()=>{
 const m=load('adSafetyService.js',{'./safeErrorLog':{logError:()=>{}},'./agePolicy':{}});
 let queried=false;
 assert.equal(await m.markContentIneligible({query:async()=>{queried=true}},'story',id,'violence','system',id),false);
 assert.equal(queried,false);
});
