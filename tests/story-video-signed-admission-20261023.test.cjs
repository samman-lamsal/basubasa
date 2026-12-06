'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {createSignedVideoHttpAssembly}=require('../review_proposals/r2VideoSignedHttpAttachmentAssembly_REVIEW_ONLY.cjs');
const actor={id:'11111111-1111-4111-8111-111111111111',sessionId:'22222222-2222-4222-8222-222222222222',authVersion:0,accountType:'normal'};
function fixture({n=0,allowed=true,status='active',outcome='ok'}={}){
 const calls=[];const connect=async()=>{throw Error('NO_ACCOUNT_LOCK_OR_STORAGE_ALLOWED');};
 const webPool={connect,async query(sql,args){calls.push(sql);assert.equal(args[0],actor.id);
  if(sql.includes('COUNT(*)'))return {rowCount:1,rows:[{n}]};
  assert.match(sql,/SELECT public.basubasa_reserve_upload_attempt_review_v1/);
  return {rowCount:1,rows:[{allowed}]};}};
 const signed=createSignedVideoHttpAssembly({webPool,journalLoginPool:{connect},storyCommitPool:{connect},reelCommitPool:{connect},signingKey:'11'.repeat(32),
  r2:{uploadBuffer:connect,headObject:connect,getObject:connect},
  readAccount:async(db,request)=>{assert.equal(db,webPool);assert.equal(request.operation,'account');
   return {outcome,account:{status,account_type:'normal',auth_version:0,email_verified_at:new Date(),deactivated_at:null,deletion_requested_at:null}};}});
 return {signed,calls};
}
test('admission reserves execute-only quota without account locking or rate DML',async()=>{const f=fixture();assert.equal(await f.signed.admitStoryUpload(actor),true);assert.equal(f.calls.length,2);});
test('daily quota denies before hourly reservation',async()=>{const f=fixture({n:10});assert.equal(await f.signed.admitStoryUpload(actor),false);assert.equal(f.calls.length,1);});
test('hourly quota denial is preserved',async()=>{const f=fixture({allowed:false});assert.equal(await f.signed.admitStoryUpload(actor),false);});
test('invalid quota evidence fails closed',async()=>{for(const opts of [{n:'0'},{n:-1},{allowed:'true'}])await assert.rejects(fixture(opts).signed.admitStoryUpload(actor));});
test('revoked signed session denies before queries',async()=>{const f=fixture({outcome:'invalid'});await assert.rejects(f.signed.admitStoryUpload(actor));assert.equal(f.calls.length,0);});
test('anonymous and nonactive principals deny before quota queries',async()=>{const f=fixture();await assert.rejects(f.signed.admitStoryUpload({...actor,accountType:'anonymous'}));assert.equal(f.calls.length,0);await assert.rejects(fixture({status:'suspended'}).signed.admitStoryUpload(actor));});
