'use strict';
// ROUND 8 (V9): copy of the V8 fixture (unchanged) with the real signed read capability on the
// restricted web pool, HTTP security negatives, concurrent uploads, an interrupted assembly and
// scratch cleanup. Driven only by tools/BASUBASA_REAL_VIDEO_PG18_HTTP_MULTIPART_V9_20261106.py.
// REVIEW ONLY. Live application latches stay false. This process exercises the
// existing Express/JWT/Multer/FFmpeg routes and signed PG commit against a
// brand-new socket-only PG18 scratch cluster. In-memory conditional R2 fake.
// HTTP presentation and pre-transcode story quota queries are simulated; signed
// attachments and independent persistence are REAL PostgreSQL transactions.
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const fs=require('node:fs');
const fsp=require('node:fs/promises');
const path=require('node:path');
const cp=require('node:child_process');
const Module=require('node:module');
const {Readable}=require('node:stream');
const {Pool}=require('pg');
const {strictBufferRefusalActive,consumeForBufferWrite}=require('../backend/services/r2JournaledBufferFence');
const ROOT=path.resolve(__dirname,'..');
const originalLoad=Module._load;
const safeStage=(s)=>typeof s==='string'&&/^[A-Z_]{1,75}$/.test(s)?s:'UNKNOWN';
const fail=(stage,e)=>{
  const o={status:'NO_GO',stage:safeStage(stage),sqlstate:/^[0-9A-Z]{5}$/.test(e?.code||'')?e.code:null};
  const m=String(e?.message||'');
  const match=m.match(/permission denied for (?:table|schema|function|sequence) ([A-Za-z_][A-Za-z0-9_]{0,79})/);
  if(match){o.permission_kind='table';o.permission_object=match[1];}
  if(e?.storageChecks && typeof e.storageChecks==='object') {
    o.storage_checks=e.storageChecks;
  }
  process.stdout.write(JSON.stringify(o)+'\n');
  process.exitCode=1;
};
async function run(){
  if(process.env.NODE_ENV!=='test'||process.env.BASUBASA_PG_PRIVATE_ONLY!=='1'||
    process.env.BASUBASA_REFUSE_UNJOURNALED_R2_BUFFER_WRITES!=='1'||
    process.env.BASUBASA_EXPLICIT_LOCAL_HTTP_ACCEPTANCE!=='YES')throw Error('UNSAFE_TEST_CONFIG');
  const cfg=JSON.parse(process.env.BASUBASA_SCRATCH_CONTEXT||'{}');
  const {socket,port,db,webPass,journalPass,storyPass,reelPass,owner,session,anon,anonSession,secret,dir,revokedSession,expiredSession,negAcct,negSession,concAcct,concSession}=cfg;
  for(const n of ['socket','db','webPass','journalPass','storyPass','reelPass','owner','session','anon','anonSession','secret','dir','revokedSession','expiredSession','negAcct','negSession','concAcct','concSession']){
    assert.equal(typeof cfg[n],'string');assert.ok(cfg[n].length>3);
  }
  assert.ok(socket.startsWith('/home/samman/basubasa-reel-pair-scratch-'));
  assert.ok(dir.startsWith('/home/samman/basubasa-reel-pair-scratch-'));
  assert.ok(/^basubasa_staging_[0-9a-f]{16}$/.test(db));
  assert.match(secret,/^[a-f0-9]{64}$/);
  for(const file of ['backend/app.js','backend/routes/reels.js','backend/routes/storyVideoUploads.js',
   'review_proposals/r2VideoSignedHttpAttachmentAssembly_REVIEW_ONLY.cjs']){
    assert.ok(fs.statSync(path.join(ROOT,file)).isFile());
  }
  for(const file of ['backend/services/r2AttestedStoryVideoRouteReview.js',
   'backend/services/r2AttestedReelRouteReview.js']){
    assert.match(fs.readFileSync(path.join(ROOT,file),'utf8'),/RELEASE_APPROVED_IN_SOURCE\s*=\s*false/);
  }
  assert.equal(strictBufferRefusalActive(),true);
  const HOME=await fsp.mkdtemp(path.join(dir,'real-http-'));
  const pools=[];
  function pool(user,password){
    const p=new Pool({host:socket,port,database:db,user,password,ssl:false,max:2,
      connectionTimeoutMillis:5000,idleTimeoutMillis:1500,statement_timeout:20000,query_timeout:24000});
    pools.push(p);return p;
  }
  const webPool=pool('basubasa_web_staging',webPass);
  const journalLoginPool=pool('basubasa_r2_video_login',journalPass);
  const storyCommitPool=pool('basubasa_story_login',storyPass);
  const reelCommitPool=pool('basubasa_reel_pair_login',reelPass);
  const accountRead=async(dbConn,{user})=>{
    assert.equal(dbConn,webPool);
    if(!user||![owner,anon,negAcct,concAcct].includes(user.id))return {outcome:'denied'};
    const q=await dbConn.query(`SELECT a.status,a.account_type,a.auth_version,a.email_verified_at,
       a.deactivated_at,a.deletion_requested_at,a.suspended_until FROM public.accounts a
       JOIN public.sessions s ON s.account_id=a.id AND s.id=$2
       WHERE a.id=$1 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()`,[user.id,user.sessionId]);
    return q.rowCount===1?{outcome:'ok',account:q.rows[0]}:{outcome:'denied'};
  };
  // Presentation-only route DB stub. This is NOT used to authorize attachment;
  // independent PG18 readback below checks the actual persisted records.
  const presentationDb={
    async query(sql,params=[]){
      const s=String(sql);
      if(s.includes('basubasa_upload_rate_counters'))return {rowCount:1,rows:[{attempts:1}]};
      if(s.includes('FROM public.reels WHERE id='))return {rowCount:1,rows:[{created_at:'2026-10-20T00:00:00Z'}]};
      if(s.includes('FROM public.normal_profiles'))return {rowCount:1,rows:[{is_private:false}]};
      if(s.includes('FROM public.anonymous_aliases'))return {rowCount:1,rows:[{public_alias:'anon_abcdef12'}]};
      throw Error('UNEXPECTED_HTTP_PRESENTATION_QUERY');
    },
    async connect(){return {async query(sql){
      const s=String(sql);
      if(s==='BEGIN'||s==='ROLLBACK')return {rowCount:0};
      if(s.includes('SELECT id FROM public.accounts'))return {rowCount:1,rows:[{id:owner}]};
      if(s.includes('SELECT COUNT(*)::int AS n'))return {rowCount:1,rows:[{n:0}]};
      throw Error('UNEXPECTED_HTTP_QUOTA_QUERY');
    },release(){}};}
  };
  const stored=new Map();const observed=[];let failNextPut=false;
  const r2=Object.freeze({
    async uploadBuffer({kind,key,buffer,contentType,capability}){
      consumeForBufferWrite({capability,kind,key,buffer,contentType});
      if(failNextPut){failNextPut=false;observed.push('PUT_FAILED');throw Object.assign(Error('injected storage failure'),{name:'InternalError'});}
      assert.equal(kind,'reels');assert.ok(Buffer.isBuffer(buffer));
      const k=kind+':'+key;assert.equal(stored.has(k),false,'CREATE_ONLY_REQUIRED');
      stored.set(k,{bytes:Buffer.from(buffer),contentType});observed.push('PUT');
      return {provider:'r2',key,sizeBytes:buffer.length};
    },
    async headObject({kind,key}){
      const item=stored.get(kind+':'+key);if(!item)throw Error('NOT_FOUND');
      return {ContentLength:item.bytes.length,
        ETag:'"'+crypto.createHash('sha256').update(item.bytes).digest('hex')+'"',ContentType:item.contentType};
    },
    async getObject({kind,key,ifMatch}){
      const item=stored.get(kind+':'+key);if(!item)throw Error('NOT_FOUND');
      const tag='"'+crypto.createHash('sha256').update(item.bytes).digest('hex')+'"';
      if(tag!==ifMatch)throw Error('CONDITIONAL_READBACK_FAILED');
      observed.push('GET');
      return {ContentLength:item.bytes.length,ETag:tag,ContentType:item.contentType,
        Body:Readable.from([Buffer.from(item.bytes)])};
    }
  });
  let latchHits=0,readHits=0,stage='INITIALIZE';const negatives=[];
  Module._load=function(request,parent,isMain){
    const from=parent?.filename||'';
    if(from.startsWith(ROOT)&&(request==='../db'||request==='./db'))return presentationDb;
    if(from.startsWith(ROOT)&&(request==='./readCapability'||request==='../services/readCapability')){
      // Real module, real HMAC capability, verified by basubasa_read_capability_v2 in PG18 on the web pool.
      const real=originalLoad.call(this,request,parent,isMain);readHits++;
      return {...real,signedRead:(_db,context)=>real.signedRead(webPool,context)};
    }
    if(from.startsWith(ROOT)&&/(?:^|\/)r2FirstMedia$/.test(request))return {
      uploadVerified:async()=>{throw Error('LEGACY_WRITER_DENIED');},
      cleanupUnreferenced:async()=>{throw Error('LEGACY_DELETE_DENIED');}};
    if(from.startsWith(ROOT)&&/(?:^|\/)r2Mirror$/.test(request))
      return async()=>{throw Error('LEGACY_MIRROR_DENIED');};
    if(from.startsWith(ROOT)&&(request==='../services/r2AttestedStoryVideoRouteReview'||
      request==='../services/r2AttestedReelRouteReview')){
      const mod=originalLoad.call(this,request,parent,isMain);latchHits++;
      return {...mod,isEnabledFor:()=>true};
    }
    return originalLoad.call(this,request,parent,isMain);
  };
  try {
    stage='VIDEO_PREP';
    const exec=cp.execFileSync;
    exec('ffmpeg',['-version'],{stdio:'ignore'});exec('ffprobe',['-version'],{stdio:'ignore'});
    process.env.JWT_ACCESS_SECRET='local-http-jwt-'+crypto.randomBytes(28).toString('hex');
    process.env.BASUBASA_TEST_STORY_VIDEO_ROOT=path.join(HOME,'stories');
    process.env.BASUBASA_TEST_REEL_ROOT=path.join(HOME,'reels');
    for(const d of ['tmp','videos','thumbnails'])await fsp.mkdir(path.join(HOME,'reels',d),{recursive:true});
    process.env.BASUBASA_STORIES_ENABLED='1';
    process.env.BASUBASA_STORY_MEDIA_REVIEW_ENABLED='1';
    process.env.BASUBASA_STORY_VIDEO_UPLOAD_ENABLED='1';
    process.env.BASUBASA_R2_FIRST='1';
    process.env.BASUBASA_R2_PILOT_ACCOUNT_IDS=[owner,anon,negAcct,concAcct].join(',');
    process.env.BASUBASA_REEL_MUSIC_ENABLED='0';
    process.env.BASUBASA_MUSIC_ENABLED='0';
    const input=path.join(HOME,'synthetic.mp4');
    exec('ffmpeg',['-hide_banner','-loglevel','error','-nostdin','-y','-f','lavfi','-i',
      'color=c=blue:s=320x568:r=15','-t','1.0','-an','-c:v','libx264',
      '-pix_fmt','yuv420p',input],{timeout:30000});
    const express=require('express'),supertest=require('supertest'),jwt=require('jsonwebtoken');
    const {createSignedVideoHttpAssembly,isSignedVideoHttpAssembly}=
      require('../review_proposals/r2VideoSignedHttpAttachmentAssembly_REVIEW_ONLY.cjs');
    stage='SIGNED_ASSEMBLY';
    const signed=createSignedVideoHttpAssembly({webPool,journalLoginPool,storyCommitPool,
      reelCommitPool,r2,signingKey:secret,readAccount:accountRead});
    assert.ok(isSignedVideoHttpAssembly(signed));
    const {createApp}=require('../backend/app');
    const routeCache=new Map(),noop=()=> (_req,_res,next)=>next();
    const app=createApp({pool:presentationDb,express,environment:'test',signedVideoAssembly:signed,
      helmet:noop,cors:noop,rateLimit:noop,
      loadRoute(name){
        if(name==='storyReports')return {publicRouter:express.Router(),moderatorRouter:express.Router()};
        if(name==='storyVideoUploads')return require('../backend/routes/storyVideoUploads');
        if(name==='reels')return require('../backend/routes/reels');
        if(!routeCache.has(name))routeCache.set(name,express.Router());return routeCache.get(name);
      }});
    assert.equal(latchHits,2);
    const sessionOf={[owner]:session,[anon]:anonSession,[negAcct]:negSession,[concAcct]:concSession};
    const bearer=id=>jwt.sign({sub:id,authVersion:0,sessionId:sessionOf[id]},
      process.env.JWT_ACCESS_SECRET,{algorithm:'HS256',expiresIn:3600});
    const api=supertest(app);
    let res;
    stage='HTTP_DENIALS';
    res=await api.post('/api/stories/video/upload').attach('video',input,'demo.mp4');
    assert.equal(res.status,401,JSON.stringify(res.body));
    res=await api.post('/api/stories/video/upload').set('Authorization','Bearer broken.token.value')
      .attach('video',input,'demo.mp4');
    assert.equal(res.status,401,JSON.stringify(res.body));
    res=await api.post('/api/stories/video/upload').set('Authorization','Bearer '+bearer(anon))
      .attach('video',input,'demo.mp4');
    assert.equal(res.status,403,JSON.stringify(res.body));
    stage='HTTP_SECURITY_NEGATIVES';
    const neg=async(label,req,want)=>{const before=observed.length,objs=stored.size;const r=await req;
      assert.equal(r.status,want,label+' '+JSON.stringify(r.body));
      assert.equal(observed.length,before,label+' storage');assert.equal(stored.size,objs,label+' objects');negatives.push(label);};
    const up=tok=>api.post('/api/stories/video/upload').set('Authorization','Bearer '+tok);
    const claims=(o={})=>({sub:owner,authVersion:0,sessionId:session,...o});
    const key=process.env.JWT_ACCESS_SECRET;
    await neg('JWT signed with a different key',up(jwt.sign(claims(),'other-'+key,{algorithm:'HS256',expiresIn:3600})).attach('video',input,'demo.mp4'),401);
    await neg('unsigned alg:none JWT',up(Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')+'.'+Buffer.from(JSON.stringify(claims())).toString('base64url')+'.').attach('video',input,'demo.mp4'),401);
    await neg('expired JWT',up(jwt.sign({...claims(),exp:Math.floor(Date.now()/1000)-60},key,{algorithm:'HS256'})).attach('video',input,'demo.mp4'),401);
    await neg('stale auth_version',up(jwt.sign(claims({authVersion:1}),key,{algorithm:'HS256',expiresIn:3600})).attach('video',input,'demo.mp4'),401);
    await neg('revoked session',up(jwt.sign(claims({sessionId:revokedSession}),key,{algorithm:'HS256',expiresIn:3600})).attach('video',input,'demo.mp4'),401);
    await neg('expired session',up(jwt.sign(claims({sessionId:expiredSession}),key,{algorithm:'HS256',expiresIn:3600})).attach('video',input,'demo.mp4'),401);
    await neg('wrong owner: session of another account',up(jwt.sign(claims({sessionId:anonSession}),key,{algorithm:'HS256',expiresIn:3600})).attach('video',input,'demo.mp4'),401);
    await neg('unknown account with a valid session id',up(jwt.sign(claims({sub:crypto.randomUUID()}),key,{algorithm:'HS256',expiresIn:3600})).attach('video',input,'demo.mp4'),401);
    await neg('oversized upload (>100 MiB) refused',up(bearer(negAcct)).attach('video',Buffer.alloc(100*1024*1024+1,0),'big.mp4'),413);
    await neg('second file part refused',up(bearer(negAcct)).attach('video',input,'a.mp4').attach('extra',input,'b.mp4'),400);
    await neg('non-video bytes refused by ffprobe',up(bearer(negAcct)).attach('video',Buffer.from('not a video at all'),'fake.mp4'),422);
    // Rejected uploads still count: the 3/hour attempt limit is reserved before multipart parsing.
    await neg('hourly attempt limit counts rejected uploads (429)',up(bearer(negAcct)).attach('video',input,'demo.mp4'),429);
    assert.ok(readHits>=1,'REAL_READ_CAPABILITY_NOT_LOADED');
    stage='HTTP_STORY_REAL_DB';
    res=await api.post('/api/stories/video/upload').set('Authorization','Bearer '+bearer(owner))
      .attach('video',input,'demo.mp4');
    assert.equal(res.status,201,JSON.stringify(res.body));
    assert.equal(res.body.media.reviewStatus,'pending');
    const storyMediaId=res.body.media.id;
    stage='HTTP_REEL_NORMAL_REAL_DB';
    res=await api.post('/api/reels/upload').set('Authorization','Bearer '+bearer(owner))
      .field('caption','Private accepted').attach('video',input,'demo.mp4');
    assert.equal(res.status,201,JSON.stringify(res.body));
    assert.equal(res.body.reel.reviewStatus,'pending');
    assert.equal(res.body.reel.author.type,'normal');
    const normal=res.body.reel;
    stage='HTTP_REEL_ANON_REAL_DB';
    res=await api.post('/api/reels/upload').set('Authorization','Bearer '+bearer(anon))
      .field('caption','Private anonymous').attach('video',input,'demo.mp4');
    assert.equal(res.status,201,JSON.stringify(res.body));
    assert.equal(res.body.reel.reviewStatus,'pending');
    assert.equal(res.body.reel.author.type,'anonymous');
    assert.match(res.body.reel.author.alias,/^anon_[a-f0-9]{8}$/);
    const anonymous=res.body.reel;
    stage='VERIFY_FIVE_STORAGE_OBJECTS';
    // Diagnostic contains only bounded counts and fixed-name booleans. No UUIDs,
    // file contents, database credentials, upload keys, or tokens leave staging.
    // The public Reel descriptor intentionally exposes `mediaId` (not `id`).
    // Preserve strict five-UUID and five-distinct-object checks below.
    const mids=[normal?.video?.mediaId,normal?.thumbnail?.mediaId,
      anonymous?.video?.mediaId,anonymous?.thumbnail?.mediaId,storyMediaId];
    const putCount=observed.filter(x=>x==='PUT').length;
    const getCount=observed.filter(x=>x==='GET').length;
    const checks={
      fiveObjects:stored.size===5,
      fivePuts:putCount===5,
      fiveGets:getCount===5,
      twoDistinctReels:new Set([normal.id,anonymous.id]).size===2,
      fiveDefinedMediaIds:mids.every(x=>typeof x==='string'&&x.length===36),
      fiveDistinctMediaIds:new Set(mids).size===5
    };
    if(Object.values(checks).some(x=>x!==true)) {
      const err=new Error('STORAGE_ASSERTION_MISMATCH');
      err.storageChecks={objectCount:stored.size,putCount,getCount,
        distinctReelCount:new Set([normal.id,anonymous.id]).size,
        definedMediaCount:mids.filter(x=>typeof x==='string'&&x.length===36).length,
        distinctMediaCount:new Set(mids).size,passed:checks};
      throw err;
    }
    stage='HTTP_CONCURRENT_UPLOADS';
    const [c1,c2]=await Promise.all([1,2].map(()=>api.post('/api/stories/video/upload').set('Authorization','Bearer '+bearer(concAcct)).attach('video',input,'demo.mp4')));
    // Single-flight transcoder: exactly one concurrent upload proceeds; the other is refused as busy
    // (503 + Retry-After) before any multipart processing or storage write.
    const ok201=[c1,c2].filter(r=>r.status===201),busy=[c1,c2].filter(r=>r.status===503);
    assert.equal(ok201.length,1,JSON.stringify([c1.status,c2.status]));assert.equal(busy.length,1);
    assert.equal(busy[0].body.error,'Video processor busy');assert.equal(busy[0].headers['retry-after'],'10');
    const concurrentMediaIds=[ok201[0].body.media.id];
    assert.equal(new Set([...mids,...concurrentMediaIds]).size,6);
    assert.equal(ok201[0].body.media.reviewStatus,'pending');
    assert.equal(stored.size,6);
    stage='HTTP_INTERRUPTED_ASSEMBLY';
    failNextPut=true;
    const broken=await api.post('/api/stories/video/upload').set('Authorization','Bearer '+bearer(concAcct)).attach('video',input,'demo.mp4');
    // Uncertain PUT outcome: never retried or overwritten; journal kept for reconciliation (round 8 orphan worker).
    assert.equal(broken.status,409,'interrupted upload status '+broken.status);
    assert.equal(broken.body.code,'R2_UPLOAD_RECONCILIATION_REQUIRED');
    assert.equal(stored.size,6,'NO_OBJECT_AFTER_INTERRUPTION');assert.equal(failNextPut,false);
    stage='SCRATCH_CLEANUP';
    const leftovers=[];const walk=async d=>{for(const e of await fsp.readdir(d,{withFileTypes:true}).catch(()=>[])){
      const p=path.join(d,e.name);if(e.isDirectory())await walk(p);else leftovers.push(p);}};
    await walk(path.join(HOME,'stories'));
    assert.equal(leftovers.length,0,'STORY_SCRATCH_FILES_LEFT');
    process.stdout.write(JSON.stringify({status:'READY_INDEPENDENT_DB_VERIFICATION',negatives,concurrentMediaIds,
      interruptedStatus:broken.status,realReadCapability:readHits>=1,
      reelIds:[normal.id,anonymous.id],mediaIds:mids,storyMediaId,mediaCount:stored.size-concurrentMediaIds.length,totalStoredObjects:stored.size,
      httpCommits:3,realJwt:true,realMultipart:true,realFfmpeg:true,r2Mock:true})+'\n');
  }catch(e){fail(stage,e)}
  finally{
    Module._load=originalLoad;
    await Promise.allSettled(pools.map(p=>p.end()));
    try{await fsp.rm(HOME,{recursive:true,force:true});}
    catch(_){process.stderr.write('MANUAL_REVIEW_REQUIRED_HTTP_TMP\n');process.exitCode=1;}
  }
}
run().catch(e=>fail('INITIALIZE',e));
