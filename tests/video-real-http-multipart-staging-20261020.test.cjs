'use strict';
// ISOLATED REVIEW ACCEPTANCE. This test forcibly substitutes source-closed latch
// evaluations ONLY INSIDE this disposable Node process. It does not alter or
// enable production application files, contact R2, or connect to PostgreSQL.
// Real: Express, real JWT HS256 verification, Multer multipart, FFmpeg/FFprobe,
// signed HTTP assembly, file SHA snapshots, Story/Reel route handlers.
// Simulated: account DB reads, journal, private storage, DB signed commit.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const Module = require('node:module');

const ROOT = path.resolve(__dirname,'..');
const must = (...files) => {
  for (const file of files) if(!fs.existsSync(path.join(ROOT,file))) throw new Error('Missing sanitized source dependency: '+file);
};
must('backend/app.js','backend/routes/reels.js','backend/routes/storyVideoUploads.js',
  'review_proposals/r2VideoSignedHttpAttachmentAssembly_REVIEW_ONLY.cjs');
for (const [name,fragment] of [
  ['Reel','backend/services/r2AttestedReelRouteReview.js'],
  ['Story','backend/services/r2AttestedStoryVideoRouteReview.js']]) {
  assert.match(fs.readFileSync(path.join(ROOT,fragment),'utf8'),
    /RELEASE_APPROVED_IN_SOURCE\s*=\s*false/,name+' production source latch must remain closed');
}
if (process.env.BASUBASA_EXPLICIT_LOCAL_HTTP_ACCEPTANCE !== 'YES' ||
    process.env.NODE_ENV && process.env.NODE_ENV !== 'test') {
  throw Error('Explicit test-only staging approval required; refusing to start');
}
const HOME = fs.mkdtempSync(path.join(os.tmpdir(),'basubasa-video-http-'));
const secret = 'local-test-only-video-jwt-'+crypto.randomBytes(18).toString('hex');
const OWNER = crypto.randomUUID(), ANON = crypto.randomUUID();
const SESSIONS = {[OWNER]:crypto.randomUUID(), [ANON]:crypto.randomUUID()};
const ACCOUNT = id => ({id,account_type:id===ANON?'anonymous':'normal',status:'active',
 auth_version:4,email_verified_at:new Date('2026-01-02T00:00:00Z'),
 suspended_until:null,deactivated_at:null,deletion_requested_at:null});
const counts = {http:0, sign:0, signedStory:0, signedReel:0, storageReadbacks:0,
  directDml:0, productionRoute:0};
const committed = [];
const KEY = 'ac'.repeat(32);
const databaseName = 'synthetic_http_video_not_postgresql';
const DB = {
 async query(sql,params=[]) {
   const s=String(sql);
   if(s.includes('basubasa_upload_rate_counters')) return {rowCount:1,rows:[{attempts:1}]};
   if(s.includes('FROM public.reels WHERE id=')) {
     if(!committed.some(x=>x.kind==='reel' && x.claim.reelId===params[0])) throw Error('Synthetic Reel not committed');
     return {rowCount:1,rows:[{created_at:'2026-10-20T00:00:00Z'}]};
   }
   if(s.includes('FROM public.normal_profiles'))return {rowCount:1,rows:[{is_private:false}]};
   if(s.includes('FROM public.anonymous_aliases'))return {rowCount:1,rows:[{public_alias:'anon_abcdef12'}]};
   throw Error('Unexpected web mock query: '+s.slice(0,90));
 },
 async connect() {return {
   async query(sql){const s=String(sql);
     if(s==='BEGIN'||s==='ROLLBACK')return {rowCount:0};
     if(s.includes('SELECT id FROM public.accounts'))return {rowCount:1,rows:[{id:OWNER}]};
     if(s.includes('SELECT COUNT(*)::int AS n'))return {rowCount:1,rows:[{n:0}]};
     throw Error('Unexpected web quota query');
   }, release(){}
 };}
};
const userRead = async (pool,{user}) => {
 assert.equal(pool,DB);
 if(!user || ![OWNER,ANON].includes(user.id) ||
   user.sessionId !== SESSIONS[user.id] || user.authVersion!==4) return {outcome:'not_found'};
 return {outcome:'ok',account:ACCOUNT(user.id)};
};
function pgPool(role) {
 return {
  async query(sql){if(sql==='SELECT current_database() AS name')
     return {rowCount:1,rows:[{name:databaseName}]};
    throw Error('Pool query not authorized');},
  async connect(){let active=false, pending=null;
   return {async query(sql,params){const s=String(sql);
      if(s.includes('AS login,current_user'))return {rowCount:1,rows:[{
        login:role,actor:role,database_name:databaseName,can_login:true,
        superuser:false,createdb:false,createrole:false,bypassrls:false,
        can_insert_media:false,can_execute:true}]};
      if(s==='BEGIN'){active=true;return {rowCount:0};}
      if(s.startsWith('SET LOCAL'))return {rowCount:0};
      if(s==='ROLLBACK'){pending=null;active=false;return {rowCount:0};}
      if(s==='COMMIT'){
        if(!active||!pending)throw Error('COMMIT without writer');
        committed.push(pending);pending=null;active=false;return {rowCount:0};
      }
      if(s.includes('attach_story_video_v2')){
        assert.equal(role,'basubasa_story_login');assert.equal(active,true);
        assert.equal(crypto.createHmac('sha256',Buffer.from(KEY,'hex')).update(params[0]).digest('hex'),params[1]);
        counts.sign++;counts.signedStory++;
        const claim={accountId:params[2],mediaId:params[3],attemptId:params[4],
            bytes:Number(params[5]),sha256:params[6]};
        pending={kind:'story',claim};
        return {rowCount:1,rows:[{attached:{media_id:params[3],attempt_id:params[4],
          journal_state:'attached',pending_safety_review:true,delivery_approved:false}}]};
      }
      if(s.includes('attach_reel_pair_v1')){
        assert.equal(role,'basubasa_reel_pair_login');assert.equal(active,true);
        assert.equal(crypto.createHmac('sha256',Buffer.from(KEY,'hex')).update(params[0]).digest('hex'),params[1]);
        const claim=JSON.parse(params[2]);counts.sign++;counts.signedReel++;
        pending={kind:'reel',claim};
        return {rowCount:1,rows:[{attached:{reel_id:claim.reelId,
          video_media_id:claim.videoMediaId,thumbnail_media_id:claim.thumbnailMediaId,
          anonymous_alias_id:claim.identity==='anonymous'?crypto.randomUUID():null,
          pending_safety_review:true,delivery_approved:false}}]};
      }
      throw Error('Unexpected signed PG mock query '+s.slice(0,95));
    },release() {if(active)throw Error('Transaction returned without COMMIT/ROLLBACK');}};
  }
 };
}
const originalLoad=Module._load;
let latched = false;
// The entire override exists only in this process; no files are modified.
Module._load=function(request,parent,isMain){
 const from=parent?.filename||'';
 if (from.startsWith(ROOT) && (request==='../db'||request==='./db'))return DB;
 if (from.startsWith(ROOT) && (request==='./readCapability'||request==='../services/readCapability'))
   return {signedRead:userRead};
 if(from.startsWith(ROOT) && /(?:^|\/)r2FirstMedia$/.test(request))
   return {uploadVerified:async()=>{throw Error('Legacy upload must not run');},
     cleanupUnreferenced:async()=>{throw Error('Legacy cleanup must not run');}};
 if(from.startsWith(ROOT) && /(?:^|\/)r2Mirror$/.test(request))
   return async()=>{throw Error('Legacy mirror must not run');};
 if(from.endsWith('r2VideoSignedHttpAttachmentAssembly_REVIEW_ONLY.cjs')){
   if(request==='./r2UploadJournalDb_REVIEW_ONLY.cjs')return {makeJournal:()=>({confirmAttachedInTransaction(){}})};
   if(request==='./r2VideoDedicatedHttpWorkerAssembly_REVIEW_ONLY.cjs')return {
     createRestrictedPool:()=>({query:async sql=>{
       if(sql==='SELECT current_database() AS name')return {rowCount:1,rows:[{name:databaseName}]};
       throw Error('Unexpected journal mock query');
     }})};
   if(request==='./r2CreateOnlyJournalUpload_REVIEW_ONLY.cjs')return {
     createAttestedJournaledUpload:async({attempt,verification})=>{
       assert.equal(verification,'conditional_readback');
       const bytes=await fsp.readFile(attempt.filePath);
       assert.equal(bytes.length,attempt.expectedBytes);
       assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'),attempt.expectedSha256);
       counts.storageReadbacks++;
       return {state:'verified',attemptId:attempt.attemptId,mediaId:attempt.mediaId,
         requiresAttachmentTransaction:true};
     }};
 }
 if(from.startsWith(ROOT) && (request==='../services/r2AttestedStoryVideoRouteReview'||
    request==='../services/r2AttestedReelRouteReview')){
    const mod=originalLoad.call(this,request,parent,isMain);
    latched=true;
    return {...mod,isEnabledFor:()=>true};
 }
 return originalLoad.call(this,request,parent,isMain);
};
const run=async()=>{
  const {execFileSync}=cp;
  execFileSync('ffmpeg',['-version'],{stdio:'ignore'});
  execFileSync('ffprobe',['-version'],{stdio:'ignore'});
  const video=path.join(HOME,'synthetic.mp4');
  const srcRoot=path.join(HOME,'reels');
  for(const d of ['tmp','videos','thumbnails'])
    await fsp.mkdir(path.join(srcRoot,d),{recursive:true});
  process.env.NODE_ENV='test';
  process.env.JWT_ACCESS_SECRET=secret;
  process.env.BASUBASA_TEST_STORY_VIDEO_ROOT=path.join(HOME,'stories');
  process.env.BASUBASA_TEST_REEL_ROOT=srcRoot;
  process.env.BASUBASA_STORIES_ENABLED='1';
  process.env.BASUBASA_STORY_MEDIA_REVIEW_ENABLED='1';
  process.env.BASUBASA_STORY_VIDEO_UPLOAD_ENABLED='1';
  process.env.BASUBASA_R2_FIRST='1';
  process.env.BASUBASA_R2_PILOT_ACCOUNT_IDS=[OWNER,ANON].join(',');
  process.env.BASUBASA_REEL_MUSIC_ENABLED='0';
  process.env.BASUBASA_MUSIC_ENABLED='0';
  execFileSync('ffmpeg',['-hide_banner','-loglevel','error','-nostdin','-y',
    '-f','lavfi','-i','color=c=blue:s=320x568:r=15','-t','1.0',
    '-an','-c:v','libx264','-pix_fmt','yuv420p',video],{timeout:30000});
  const express=require('express');
  const supertest=require('supertest');
  const jwt=require('jsonwebtoken');
  const {createSignedVideoHttpAssembly,isSignedVideoHttpAssembly}=
   require('../review_proposals/r2VideoSignedHttpAttachmentAssembly_REVIEW_ONLY.cjs');
  const webPool={...DB,
    async query(sql,params){if(sql==='SELECT current_database() AS name')
      return {rowCount:1,rows:[{name:databaseName}]};
      if(String(sql).includes('INSERT INTO public.story_video_upload_intents'))return {
        rowCount:1,rows:[{media_id:params[0],owner_account_id:params[1],object_key:params[2],status:'uploading'}]};
      if(String(sql).includes('UPDATE public.story_video_upload_intents'))return {rowCount:1};
      return DB.query(sql,params);
    }};
  // The account reader explicitly expects the webPool passed by the assembly.
  const readAccount=async(db,claim)=>{assert.equal(db,webPool);
    return {outcome:'ok',account:ACCOUNT(claim.user.id)};};
  const dummyR2={async uploadBuffer(){throw Error('Never upload to real R2');},
    async getObject(){throw Error('Never read real R2');},
    async headObject(){throw Error('Never HEAD real R2');}};
  const signed=createSignedVideoHttpAssembly({webPool,
    journalLoginPool:pgPool('basubasa_r2_video_login'),
    storyCommitPool:pgPool('basubasa_story_login'),
    reelCommitPool:pgPool('basubasa_reel_pair_login'),
    r2:dummyR2,signingKey:KEY,readAccount});
  assert.ok(isSignedVideoHttpAssembly(signed));
  const {createApp}=require('../backend/app');
  const routes=new Map();
  const noop=()=> (req,res,next)=>next();
  const app=createApp({pool:DB,express,environment:'test',signedVideoAssembly:signed,
    helmet:noop,cors:noop,rateLimit:noop,
    loadRoute(name){
      if(name==='storyReports')return {publicRouter:express.Router(),moderatorRouter:express.Router()};
      if(name==='storyVideoUploads')return require('../backend/routes/storyVideoUploads');
      if(name==='reels')return require('../backend/routes/reels');
      if(!routes.has(name))routes.set(name,express.Router());
      return routes.get(name);
    }});
  assert.ok(latched,'Synthetic test-only source latch replacements were not installed');
  const token=id=>jwt.sign({sub:id,authVersion:4,sessionId:SESSIONS[id]},secret,
    {algorithm:'HS256',expiresIn:3600});
  const api=supertest(app);
  let result=await api.post('/api/stories/video/upload').attach('video',video,'demo.mp4');
  assert.equal(result.status,401,JSON.stringify(result.body));
  const before=committed.length;
  result=await api.post('/api/stories/video/upload').set('Authorization','Bearer wrong.jwt.value')
    .attach('video',video,'demo.mp4');
  assert.equal(result.status,401,JSON.stringify(result.body));
  assert.equal(committed.length,before);
  result=await api.post('/api/stories/video/upload').set('Authorization','Bearer '+token(ANON))
    .attach('video',video,'demo.mp4');
  assert.equal(result.status,403,JSON.stringify(result.body));
  result=await api.post('/api/stories/video/upload').set('Authorization','Bearer '+token(OWNER))
    .attach('video',video,'demo.mp4');
  assert.equal(result.status,201,JSON.stringify(result.body));
  assert.equal(result.body.media.reviewStatus,'pending');
  assert.equal(result.body.media.requiresApproval,true);
  result=await api.post('/api/reels/upload').set('Authorization','Bearer '+token(OWNER))
    .field('caption','Integration acceptance').attach('video',video,'demo.mp4');
  assert.equal(result.status,201,JSON.stringify(result.body));
  assert.equal(result.body.reel.reviewStatus,'pending');
  assert.equal(result.body.reel.author.type,'normal');
  result=await api.post('/api/reels/upload').set('Authorization','Bearer '+token(ANON))
    .field('caption','Anonymous integration').attach('video',video,'demo.mp4');
  assert.equal(result.status,201,JSON.stringify(result.body));
  assert.equal(result.body.reel.author.type,'anonymous');
  assert.match(result.body.reel.author.alias,/^anon_[a-f0-9]{8}$/);
  assert.equal(counts.signedStory,1);
  assert.equal(counts.signedReel,2);
  assert.equal(counts.storageReadbacks,5);
  assert.equal(committed.length,3);
  assert.equal(counts.directDml,0);
  console.log(JSON.stringify({status:'PASS_REAL_EXPRESS_JWT_MULTIPART_FFMPEG_SIGNED_PORT_MOCK_DB_STORAGE_ONLY',
    checks_passed:['SOURCE_SWITCHES_REMAIN_DISABLED','REAL_JWT_SIGNATURE_AND_SESSION_RECHECK',
      'REAL_MULTIPART_FFMPEG_FFPROBE_STORY_NORMAL','REAL_REEL_FFMPEG_WEBP_THUMBNAIL',
      'ANONYMOUS_REEL_AUTH_AND_ALIAS_RESPONSE','SIGNED_STORY_ONCE_REEL_TWICE',
      'FIVE_FILE_SHA256_READBACK_SIMULATED_STORAGE','PRIVATE_PENDING_RESPONSE',
      'NO_LEGACY_INSERT_MIRROR_OR_DELETE'],
    commits:committed.length,storage_readbacks:counts.storageReadbacks,
    external_database_accessed:false,r2_accessed:false,production_touched:false,
    release:'NO_GO'}));
};
run().catch(e=>{console.log(JSON.stringify({status:'NO_GO',
 stage:'STAGING_REAL_HTTP_MOCK_BOUNDARIES_FAILED',error_name:e?.name||'Error',
 error_message:String(e?.message||'Unknown').slice(0,400),
 production_touched:false,r2_accessed:false,release:'NO_GO'}));process.exitCode=1;})
 .finally(async()=>{Module._load=originalLoad;
  try{await fsp.rm(HOME,{recursive:true,force:true});}catch(e){console.error('MANUAL_REVIEW_REQUIRED_TEST_DIR',HOME);process.exitCode=1;}});
