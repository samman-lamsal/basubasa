'use strict';
process.env.BASUBASA_MEDIA_REVIEW_KEY_HEX=require('node:crypto').randomBytes(32).toString('hex'); // synthetic test-only key
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const path=require('node:path');
const crypto=require('node:crypto');
const {Readable}=require('node:stream');
const SCANNED_BYTES=Buffer.alloc(32,7);
const SCANNED_DIGEST=crypto.createHash('sha256').update(SCANNED_BYTES).digest('hex');

const routeFile=path.join(__dirname,'../backend/routes/mediaReview.js');
const MEDIA='10000000-0000-4000-8000-000000000001';
const OWNER='10000000-0000-4000-8000-000000000002';
const MOD='10000000-0000-4000-8000-000000000003';
const BASE={id:MEDIA,owner_account_id:OWNER,storage_provider:'r2',status:'ready',deleted_at:null,
  public_delivery_status:'pending',public_delivery_approved_at:null,object_key:`avatars/${MEDIA}.webp`,
  purpose:'avatar',media_type:'image',mime_type:'image/webp',size_bytes:32,owner_status:'active',owner_deactivated_at:null,owner_deletion_requested_at:null,attached:true};
function create(options={}) {
 const calls=[],release=[],routes={};
 const statements=[];
 const client={
  async query(sql){
   statements.push(sql);
   if(sql.startsWith('SET LOCAL ')){
    calls.push(sql);
    if(options.failTimeoutSetup)throw Object.assign(Error('synthetic setup failure'),{code:'42501'});
    return {};
   }
   if(sql==='SET TRANSACTION ISOLATION LEVEL READ COMMITTED'){calls.push(sql);return {};}
   if(sql.includes('basubasa_media_review_authorize_v1')){calls.push('account-lock');if(options.lockFailure)throw Object.assign(Error('synthetic lock failure'),{code:options.lockFailure});return {rowCount:1,rows:[{result:{outcome:'ok',ownerAccountId:OWNER}}]};}
   if(sql.includes('basubasa_media_review_live_v1'))return {rowCount:1,rows:[{live:true}]};
   if(sql.startsWith('SELECT owner_account_id'))return {rowCount:1,rows:[{owner_account_id:OWNER}]};
   if(sql.includes('FROM public.accounts')){
    calls.push('account-lock');
    if(options.lockFailure)throw Object.assign(Error('synthetic lock failure'),{code:options.lockFailure});
    return {rowCount:2,rows:[{id:OWNER},{id:MOD,role:'moderator',status:'active',auth_version:1,email_verified_at:new Date(),deactivated_at:null,deletion_requested_at:null}]};
   }
   if(sql.includes('FROM public.sessions'))return {rowCount:1,rows:[{id:MOD}]};
   const op=sql==='BEGIN'?'begin':sql==='ROLLBACK'?'rollback':sql==='COMMIT'?'commit':
     sql.includes('FROM media_assets m')?'media':sql.includes('FROM media_safety_jobs j')?'safety':
     sql.includes('UPDATE media_assets')?'update':sql.includes('INSERT INTO media_delivery_reviews')?'audit':'unexpected';
   calls.push(op);
   if(op==='unexpected')throw Error('Unexpected SQL');
   if(options.failAt===op)throw Error(`simulated ${op} database error`);
   if(op==='media')return {rowCount:options.missingMedia?0:1,rows:options.missingMedia?[]:[{...BASE,
    ...(options.decision==='revoke'?{public_delivery_status:'approved',public_delivery_approved_at:new Date()}:{}),
    ...(options.media||{})}]};
   if(op==='safety')return {rowCount:options.noSafety?0:1,rows:options.noSafety?[]:[{content_sha256:SCANNED_DIGEST}]};
   if(op==='update')return {rowCount:options.updateCount??1,rows: options.badUpdateRow? []:[{
     public_delivery_approved_at:((options.decision||'approve')==='approve'?new Date():null)}]};
   if(op==='audit')return {rowCount:options.auditCount??1};
   return {};
  },
  release(discard){release.push(discard);}
 };
 const response={statusCode:200,body:null,headers:{},set(name,v){this.headers[name]=v;return this;},status(n){this.statusCode=n;return this;},json(body){this.body=body;return this;}};
 const deps={
  '../services/mediaReviewAuthorization':require('../backend/services/mediaReviewAuthorization'),
  '../services/mediaFlagOverride':require('../backend/services/mediaFlagOverride'),
  '../services/safeErrorLog':{logError(){}},
  express:{Router:()=>({post(name,...h){routes[name]=h.at(-1);}})},
  '../db':{connect:async()=>client},
  '../services/storyReviewEligibility':{pendingStoryVideoSQL:'FALSE'},
  '../services/mutedRenditionReviewEligibility':{reviewableMutedRenditionSQL:'FALSE'},
  '../services/r2Storage':{headObject:async()=>{calls.push('storage-head');return {ContentLength:32,ContentType:'image/webp',ETag:'"scan-etag"'};},getObject:async()=>({ContentLength:32,ContentType:'image/webp',ETag:'"scan-etag"',Body:Readable.from([SCANNED_BYTES])})},
  '../services/r2ImageReviewDigest':require('../backend/services/r2ImageReviewDigest'),
  '../services/r2VideoReviewDigest':require("../backend/services/r2VideoReviewDigest"),
  '../services/localMediaReviewIntegrity':async(_media,digest)=>{
   assert.equal(digest,SCANNED_DIGEST);
   calls.push('local-integrity');
   if(options.localIntegrityError)throw Error('LocalScanDigestMismatch');
  },
  '../services/reviewMediaStorageBinding':require('../backend/services/reviewMediaStorageBinding'),
  '../middleware/auth':()=>{},
  '../middleware/requireModerator':()=>{},
  '../services/independentMediaReview':()=>false,
  'node:crypto':require('node:crypto')
 };
 const m={exports:{}};
 vm.runInNewContext(fs.readFileSync(routeFile,'utf8'),{
  module:m,exports:m.exports,require:n=>{assert(n in deps,`unexpected import ${n}`);return deps[n]},
  // TC63 (mediaReview.js:178): approval requires the explicit independent-review policy flag.
  process:{env:options.policyOff?{}:{BASUBASA_REQUIRE_INDEPENDENT_MEDIA_REVIEW:'1'}},
  console:{error(){}},Date,Error
 },{filename:'mediaReview.js'});
 const req={params:{mediaId:MEDIA,decision:options.decision||'approve'},body:{note:'reviewed'},user:{id:MOD,sessionId:MOD,authVersion:1}};
 return {run:()=>routes['/:mediaId/:decision'](req,response),calls,release,response,statements};
}
test('approval commits both update and review audit before returning approved',async()=>{
 const t=create();await t.run();assert.equal(t.response.statusCode,200);assert.equal(t.response.body.approved,true);
 assert(t.calls.indexOf('update')<t.calls.indexOf('audit'));
 assert(t.calls.indexOf('audit')<t.calls.indexOf('commit'));
 assert.deepEqual(t.release,[false]);assert(!t.calls.includes('rollback'));
});
test('without the independent-review policy flag, approval is refused before UPDATE or audit (TC63)',async()=>{
 const t=create({policyOff:true});await t.run();assert.equal(t.response.statusCode,503);
 assert(!t.calls.includes('update'));assert(!t.calls.includes('audit'));assert(!t.calls.includes('commit'));
 assert(t.calls.includes('rollback'));
});
test('without the policy flag, revocation (urgent takedown) still commits',async()=>{
 const t=create({policyOff:true,decision:'revoke'});await t.run();assert.equal(t.response.statusCode,200);
 assert(t.calls.includes('audit'));assert(t.calls.includes('commit'));
});
test('revocation commits matching status and review history atomically',async()=>{
 const t=create({decision:'revoke'});await t.run();assert.equal(t.response.statusCode,200);
 assert.equal(t.response.body.approved,false);assert(t.calls.includes('audit'));assert(t.calls.includes('commit'));
 assert.deepEqual(t.release,[false]);
});
test('zero-row media UPDATE rolls back; no audit or publication success',async()=>{
 const t=create({updateCount:0});await t.run();assert.equal(t.response.statusCode,503);
 assert(!t.calls.includes('audit'));assert(!t.calls.includes('commit'));
 assert.deepEqual(t.release,[false]);assert.equal(t.calls.at(-1),'rollback');
});
test('missing UPDATE receipt rolls back, never claiming an approved state',async()=>{
 const t=create({badUpdateRow:true});await t.run();assert.equal(t.response.statusCode,503);
 assert(!t.calls.includes('audit'));assert.deepEqual(t.release,[false]);
});
test('zero-row audit INSERT rolls back media approval',async()=>{
 const t=create({auditCount:0});await t.run();assert.equal(t.response.statusCode,503);
 assert(t.calls.includes('update'));assert(t.calls.includes('audit'));
 assert(!t.calls.includes('commit'));assert.deepEqual(t.release,[false]);
});
test('audit SQL exception requires rollback and clean connection only after acknowledgement',async()=>{
 const t=create({failAt:'audit'});await t.run();assert.equal(t.response.statusCode,503);
 assert.deepEqual(t.calls.slice(-2),['audit','rollback']);assert.deepEqual(t.release,[false]);
});
test('ambiguous COMMIT never retries PUT/review nor releases client as healthy',async()=>{
 const t=create({failAt:'commit'});await t.run();assert.equal(t.response.statusCode,503);
 assert.equal(t.response.body.success,false);assert.deepEqual(t.calls.slice(-2),['audit','commit']);
 assert(!t.calls.includes('rollback'));assert.deepEqual(t.release,[true]);
});
test('failed explicit ROLLBACK disposes connection and never retries uncertain rollback',async()=>{
 const t=create({decision:'revoke',media:{public_delivery_status:'pending'},failAt:'rollback'});await t.run();
 assert.equal(t.response.statusCode,503);assert.deepEqual(t.calls.slice(-1),['rollback']);
 assert.equal(t.calls.filter(x=>x==='rollback').length,1);assert.deepEqual(t.release,[true]);
});
test('SQL failure rolls back cleanly and reports no approval',async()=>{
 const t=create({failAt:'update'});
 await t.run();assert.equal(t.response.statusCode,503);assert.deepEqual(t.release,[false]);
 assert.deepEqual(t.calls.slice(-2),['update','rollback']);
});
test('BEGIN acknowledgement failure disposes connection without an unsafe reuse',async()=>{
 const t=create({failAt:'begin'});await t.run();assert.equal(t.response.statusCode,503);
 assert.deepEqual(t.calls,['begin']);assert.deepEqual(t.release,[true]);
});
test('missing media returns 404 only after a successful ROLLBACK',async()=>{
 const t=create({missingMedia:true});await t.run();assert.equal(t.response.statusCode,404);
 assert.deepEqual(t.calls.slice(-1),['rollback']);assert.deepEqual(t.release,[false]);
});
test('missing completed safety scan blocks approval before UPDATE and audit',async()=>{
 const t=create({noSafety:true});await t.run();assert.equal(t.response.statusCode,409);
 assert(!t.calls.includes('update'));assert(!t.calls.includes('audit'));assert.deepEqual(t.release,[false]);
});
test('transaction-local wait limits are set before account locking',async()=>{
 const t=create();await t.run();assert.equal(t.response.statusCode,200);
 const setup=["SET TRANSACTION ISOLATION LEVEL READ COMMITTED","SET LOCAL lock_timeout = '2s'","SET LOCAL statement_timeout = '15s'","SET LOCAL idle_in_transaction_session_timeout = '45s'"];
 for(const sql of setup){assert.equal(t.calls.filter(c=>c===sql).length,1);assert(t.calls.indexOf(sql)>t.calls.indexOf('begin'));assert(t.calls.indexOf(sql)<t.calls.indexOf('account-lock'));}
});
test('timeout configuration failure rolls back before acquiring locks or publishing',async()=>{
 const t=create({failTimeoutSetup:true});await t.run();assert.equal(t.response.statusCode,503);
 assert(!t.calls.includes('account-lock'));assert(!t.calls.includes('update'));assert(t.calls.includes('rollback'));assert.deepEqual(t.release,[false]);
});
test('lock timeout, statement cancellation and deadlock never retry publication',async()=>{
 for(const code of ['55P03','57014','40P01']){
  const t=create({lockFailure:code});await t.run();assert.equal(t.response.statusCode,503);
  assert.equal(t.calls.filter(c=>c==='account-lock').length,1);assert(!t.calls.includes('update'));assert(!t.calls.includes('commit'));
  assert.equal(t.calls.at(-1),'rollback');assert.deepEqual(t.release,[false]);
 }
});
test('local approval passes exact scan digest to verifier before update',async()=>{
 const t=create({media:{storage_provider:'local'}});await t.run();assert.equal(t.response.statusCode,200);
 assert(t.calls.indexOf('local-integrity')<t.calls.indexOf('update'));
});
test('local digest rejection rolls back without publication or audit',async()=>{
 const t=create({media:{storage_provider:'local'},localIntegrityError:true});await t.run();assert.equal(t.response.statusCode,409);
 assert(!t.calls.includes('update'));assert(!t.calls.includes('audit'));assert.equal(t.calls.at(-1),'rollback');
});

test('approval denies deactivated, deleting and unknown owner lifecycle before storage or mutation',async()=>{
 for(const field of ['owner_deactivated_at','owner_deletion_requested_at']){
  for(const value of ['2026-10-22',undefined]){
   for(const storage_provider of ['local','r2']){
    const t=create({media:{storage_provider,[field]:value}});await t.run();
    assert.equal(t.response.statusCode,409);
    for(const step of ['storage-head','local-integrity','safety','update','audit','commit'])assert(!t.calls.includes(step),step);
    assert.equal(t.calls.at(-1),'rollback');assert.deepEqual(t.release,[false]);
   }
  }
 }
});

test('reject and revoke remain available when the owner is deactivated or deleting',async()=>{
 for(const decision of ['reject','revoke']){
  const t=create({decision,media:{owner_deactivated_at:'2026-10-22',owner_deletion_requested_at:'2026-10-22'}});
  await t.run();assert.equal(t.response.statusCode,200);assert.equal(t.response.body.approved,false);
  assert(t.calls.includes('audit'));assert(t.calls.includes('commit'));assert.deepEqual(t.release,[false]);
 }
});

test('final approval update rechecks the identical attachment policy with wall-clock expiry',async()=>{
 const t=create();await t.run();assert.equal(t.response.statusCode,200);
 const select=t.statements.find(sql=>sql.includes('FROM media_assets m'));
 const update=t.statements.find(sql=>sql.includes('UPDATE media_assets'));
 assert.ok(select);assert.ok(update);
 const start=select.indexOf('(\n');
 const end=select.indexOf(' AS attached');
 const predicate=select.slice(start,end);
 assert(start>=0 && end>start);
 assert(update.includes(predicate),'mutation must reuse the complete attachment policy');
 assert.match(update,/\$2 <> 'approve' OR/);
 assert.match(update,/p\.expires_at > clock_timestamp\(\)/);
 assert.doesNotMatch(update,/p\.expires_at > NOW\(\)/);
 assert(t.calls.indexOf('storage-head')<t.calls.indexOf('update'));
});

test('attachment lost at final update fails without audit or successful publication',async()=>{
 const t=create({updateCount:0});await t.run();
 assert(t.calls.includes('storage-head'));assert(t.calls.includes('update'));
 assert.equal(t.response.statusCode,503);assert(!t.calls.includes('audit'));assert(!t.calls.includes('commit'));
 assert.equal(t.calls.at(-1),'rollback');assert.deepEqual(t.release,[false]);
});
