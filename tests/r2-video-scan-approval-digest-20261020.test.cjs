'use strict';
process.env.BASUBASA_MEDIA_REVIEW_KEY_HEX=require('node:crypto').randomBytes(32).toString('hex'); // synthetic test-only key
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {Readable} = require('node:stream');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {execFileSync} = require('node:child_process');
const vm = require('node:vm');
const Module = require('node:module');
const {verifyR2VideoReviewDigest} = require('../backend/services/r2VideoReviewDigest');
const ID='11111111-1111-4111-8111-111111111111';
const OWNER='22222222-2222-4222-8222-222222222222';
const MOD='33333333-3333-4333-8333-333333333333';
const key=`reels/videos/${ID}.mp4`;
const bytes=Buffer.alloc(256,4); bytes.write('ftyp',4,'ascii');
const digest=crypto.createHash('sha256').update(bytes).digest('hex');
const media=Object.freeze({id:ID,object_key:key,owner_account_id:OWNER,
  storage_provider:'r2',status:'ready',deleted_at:null,purpose:'reel',
  mime_type:'video/mp4',media_type:'video',size_bytes:bytes.length,
  owner_status:'active',owner_deactivated_at:null,owner_deletion_requested_at:null,public_delivery_status:'pending',attached:true});
const binding=Object.freeze({kind:'reels',key});
const meta=Object.freeze({ContentType:'video/mp4',ContentLength:bytes.length,ETag:'"fixed-etag"'});
function fakeR2(options={}){
 const calls=[];let heads=0;
 return {calls,r2:{
  async headObject(args){calls.push(['HEAD',args]);heads++;
    if(options.headError)throw Error('network down');
    return {...meta,...(heads===2?options.headAgain:options.head)};},
  async getObject(args){calls.push(['GET',args]);
    if(options.getError)throw Error('network down');
    return {...meta,...options.get,Body:Readable.from([options.bytes??bytes])};}
 }};
}
test('video approval uses a conditional complete GET bound to scanned SHA-256',async()=>{
 const {r2,calls}=fakeR2();
 assert.equal(await verifyR2VideoReviewDigest({media,binding,expectedSha256:digest,r2}),true);
 assert.deepEqual(calls.map(x=>x[0]),['HEAD','GET','HEAD']);
 const {abortSignal,...request}=calls[1][1];
 assert(abortSignal instanceof AbortSignal);
 assert.deepEqual(request,{kind:'reels',key,ifMatch:'"fixed-etag"'});
});
test('same-size replacement is refused even when MIME and ETag are unchanged',async()=>{
 const {r2}=fakeR2({bytes:Buffer.alloc(256,9)});
 await assert.rejects(verifyR2VideoReviewDigest({media,binding,expectedSha256:digest,r2}),{code:'R2_VIDEO_DIGEST_MISMATCH'});
});
test('missing digest, incorrect binding and incorrect type fail before R2 reads',async()=>{
 for(const change of [ {expectedSha256:null}, {expectedSha256:'z'.repeat(64)},
    {media:{...media,storage_provider:'local'}},
    {binding:{kind:'images',key}}, {media:{...media,size_bytes:50_000_001}},
    {media:{...media,object_key:`reels/videos/${OWNER}.mp4`}} ]){
   const {r2,calls}=fakeR2();
   await assert.rejects(verifyR2VideoReviewDigest({media,binding,expectedSha256:digest,r2,...change}),{code:'R2_VIDEO_DIGEST_MISMATCH'});
   assert.equal(calls.length,0);
 }
});
test('partial GET, overlong GET, changed ETag, bad MIME or range are denied',async()=>{
 for(const options of [{bytes:bytes.subarray(1)},
    {bytes:Buffer.concat([bytes,Buffer.from([0])])},
    {headAgain:{ETag:'"replacement"'}},
    {get:{ContentType:'video/webm'}},
    {get:{ContentRange:'bytes 0-20/256'}}]){
   const {r2}=fakeR2(options);
   await assert.rejects(verifyR2VideoReviewDigest({media,binding,expectedSha256:digest,r2}),{code:'R2_VIDEO_DIGEST_MISMATCH'});
 }
});
test('R2 transport outage reports unavailable instead of approval',async()=>{
 for(const options of [{getError:true},{headError:true}]){
  const {r2}=fakeR2(options);
  await assert.rejects(verifyR2VideoReviewDigest({media,binding,expectedSha256:digest,r2}),{code:'R2_VIDEO_DIGEST_UNAVAILABLE'});
 }
});
function approvalFixture({candidate=media,summaryDigest=digest,altered=false,offline=false}={}){
 const routes={},statements=[];
 const client={async query(sql){
   if(sql.startsWith('SET LOCAL '))return {};
   if(sql==='SET TRANSACTION ISOLATION LEVEL READ COMMITTED')return {};
   if(sql.includes('basubasa_media_review_authorize_v1'))return {rowCount:1,rows:[{result:{outcome:'ok',ownerAccountId:OWNER}}]};
      if(sql.includes('basubasa_media_review_live_v1'))return {rowCount:1,rows:[{live:true}]};
      if(sql.startsWith('SELECT owner_account_id'))return {rowCount:1,rows:[{owner_account_id:OWNER}]};
   if(sql.includes('FROM public.accounts'))return {rowCount:2,rows:[{id:OWNER},{id:MOD,role:'moderator',status:'active',auth_version:1,email_verified_at:new Date(),deactivated_at:null,deletion_requested_at:null}]};
   if(sql.includes('FROM public.sessions'))return {rowCount:1,rows:[{id:MOD}]};
   statements.push(sql);
   if(['BEGIN','COMMIT','ROLLBACK'].includes(sql))return {rowCount:0,rows:[]};
   if(sql.includes('FROM media_assets m'))return {rowCount:1,rows:[candidate]};
   if(sql.includes('FROM media_safety_jobs j'))return {rowCount:1,rows:[{content_sha256:summaryDigest}]};
   if(sql.includes('UPDATE media_assets'))return {rowCount:1,rows:[{public_delivery_approved_at:new Date()}]};
   if(sql.includes('INSERT INTO media_delivery_reviews'))return {rowCount:1,rows:[]};
   throw Error('unexpected SQL');
 },release(){}};
 const {r2,calls}=fakeR2(offline?{getError:true}:altered?{bytes:Buffer.alloc(256,9)}:{});
 const deps={'../services/safeErrorLog':{logError(){}},'node:crypto':crypto,
  '../services/mediaReviewAuthorization':require('../backend/services/mediaReviewAuthorization'),
  '../services/mediaFlagOverride':require('../backend/services/mediaFlagOverride'),
  express:{Router:()=>({post(name,...handlers){routes[name]=handlers.at(-1);}})},
  '../db':{connect:async()=>client},
  '../services/storyReviewEligibility':{pendingStoryVideoSQL:'FALSE'},
  '../services/mutedRenditionReviewEligibility':{reviewableMutedRenditionSQL:'FALSE'},
  '../services/r2Storage':r2,
  '../services/r2ImageReviewDigest':require('../backend/services/r2ImageReviewDigest'),
  '../services/r2VideoReviewDigest':require('../backend/services/r2VideoReviewDigest'),
  '../services/localMediaReviewIntegrity':async()=>{},
  '../services/reviewMediaStorageBinding':require('../backend/services/reviewMediaStorageBinding'),
  '../middleware/auth':()=>{},'../middleware/requireModerator':()=>{},
  '../services/independentMediaReview':()=>false};
 const source=fs.readFileSync(path.resolve(__dirname,'../backend/routes/mediaReview.js'),'utf8');
 const mod={exports:{}};
 vm.runInNewContext(source,{module:mod,exports:mod.exports,require:k=>{
   assert.ok(Object.hasOwn(deps,k),`unexpected module ${k}`);return deps[k];},console:{error(){}},Error,Date,process:{env:{BASUBASA_REQUIRE_INDEPENDENT_MEDIA_REVIEW:'1'}}}); // TC63 policy flag
 const res={code:200,body:null,set(){return this;},status(x){this.code=x;return this;},json(v){this.body=v;return this;}};
 const req={params:{mediaId:ID,decision:'approve'},body:{},user:{id:MOD,sessionId:MOD,authVersion:1}};
 return {run:()=>routes['/:mediaId/:decision'](req,res),statements,calls,res};
}
test('real moderator route refuses replaced MP4 bytes before UPDATE or COMMIT',async()=>{
 const f=approvalFixture({altered:true}); await f.run();
 assert.equal(f.res.code,409);
 assert(!f.statements.some(x=>x.includes('UPDATE media_assets')));
 assert(!f.statements.includes('COMMIT'));
 assert.equal(f.statements.at(-1),'ROLLBACK');
});
test('real moderator route refuses missing digest and reports cloud read outage separately',async()=>{
 for(const setup of [{summaryDigest:null,expectedCode:409},{offline:true,expectedCode:503}]){
   const f=approvalFixture(setup); await f.run();
   assert.equal(f.res.code,setup.expectedCode);
   assert(!f.statements.some(x=>x.includes('UPDATE media_assets')));
 }
});
test('real moderator can record approval only after matching the exact private MP4',async()=>{
 const f=approvalFixture(); await f.run();
 assert.equal(f.res.code,200);assert.equal(f.res.body.approved,true);
 assert.deepEqual(f.calls.map(c=>c[0]),['HEAD','HEAD','GET','HEAD']);
 assert(f.statements.some(s=>s.includes('UPDATE media_assets')));
 assert(f.statements.includes('COMMIT'));
});

test('real FFmpeg scan returns digest of the exact source MP4 bytes',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'basubasa-video-digest-test-'));
 const file=path.join(dir,'clip.mp4');
 try {
  execFileSync('ffmpeg',['-nostdin','-hide_banner','-loglevel','error','-f','lavfi','-i','color=c=black:s=96x96:r=3:d=1',
    '-c:v','mpeg4','-q:v','4','-movflags','+faststart',file],{timeout:15000});
  const video=fs.readFileSync(file);
  const expected=crypto.createHash('sha256').update(video).digest('hex');
  const filePath=path.resolve(__dirname,'../backend/services/mediaSafetyVideoWorker.js');
  const mod=new Module(filePath,module);mod.filename=filePath;
  mod.paths=Module._nodeModulePaths(path.dirname(filePath));
  const orig=mod.require.bind(mod);
  mod.require=k=>{
   if(k==='../db')return {query(){throw Error('unexpected DB call');}};
   if(k==='./openaiModeration')return {moderateImageBuffer:async()=>({decision:'candidate_clear'})};
   if(k==='./mediaSafetyLeaseRecovery')return {recoverExpiredProcessingLeases:async()=>0};
   return orig(k);
  };
  mod._compile(fs.readFileSync(filePath,'utf8')+'\nmodule.exports._testScanVideo=scanVideo;',filePath);
  const m={...media,size_bytes:video.length};
  const result=await mod.exports._testScanVideo(m,async()=>Buffer.from(video));
  assert.equal(result.content_sha256,expected);
  assert(result.frames_scanned>=1);
  assert.deepEqual(result.review_frame_numbers,[]);
 } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
