'use strict';
// OFFLINE STITCHED REVIEW ONLY: no actual Express/JWT/PostgreSQL/R2 connection.
// Exercises the real disabled-branch route source via a VM-only test gate,
// the branded assembly, dedicated-login and journal role boundaries,
// readback, the actual Node signer and signed DB transaction contract.
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const fsp=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const crypto=require('node:crypto');
const vm=require('node:vm');
const {createImageUploadCutoverAssembly}=require('../review_proposals/r2ImageUploadCutoverAssembly_REVIEW_ONLY.cjs');
const {isEnabledFor}=require('../backend/services/r2AttestedImageRouteReview.js');
const OWNER='ea68332f-73cc-4a13-8ab9-7a949294c315';
const SESSION='1d9fa9af-32f6-40f7-94d0-21f1ed19f0cb';
const SIGNING_KEY='d'.repeat(64);
const IMAGE_BYTES=Buffer.from('Synthetic WebP output for offline assembled route contract, not an image');
const LOGIN='basubasa_r2_image_login', WORKER='basubasa_r2_image_worker';
const fakeRole=role=>({rowCount:1,rows:[{session_role:LOGIN,effective_role:role,
  can_login:role===LOGIN,superuser:false,create_db:false,create_role:false,
  replication:false,bypass_rls:false,may_set_worker:true}]});
async function createFixture({purpose='image',principal=null,quotaAllowed=true,r2Failure=false,commitFailure=false}={}) {
 const dir=await fsp.mkdtemp(path.join(os.tmpdir(),'basubasa-image-full-stitch-'));
 const calls=[];
 const stored=new Map();
 let mediaId,objectKey,observedAttempt,firstImagePath;
 const validPrincipal={id:OWNER,sessionId:SESSION,accountType:'normal',authVersion:3};
 const effectivePrincipal=principal??validPrincipal;
 const webPool={
   async query(sql,args){calls.push('WEB_QUOTA');assert.match(sql,/basubasa_reserve_upload_attempt_review_v1/);
     assert.deepEqual(args,[OWNER,purpose==='image'?'image':'avatar']);
     return {rowCount:1,rows:[{allowed:quotaAllowed}]};},
   async connect(){assert.fail('web pool must never run restricted image attachment');}
 };
 const loginPool={async connect(){calls.push('WORKER_CONNECT');let role=LOGIN;
  return {async query(sql,params=[]){
   if(sql.includes('session_user AS session_role')){calls.push('LOGIN_PROBE');return fakeRole(role);}
   if(sql==='SET ROLE basubasa_r2_image_worker'){calls.push('SET_ROLE');role=WORKER;return {};}
   if(sql.includes('current_user AS effective_role')){
    calls.push('WORKER_PROBE');return fakeRole(role);
   }
   assert.equal(role,WORKER,'database writes must use worker role');
   if(sql.includes('INSERT INTO public.basubasa_r2_upload_attempts_review_v1')) {
    calls.push('JOURNAL_RESERVED');observedAttempt=params[0];mediaId=params[1];objectKey=params[4];return {rowCount:1,rows:[{attempt_id:params[0],state:'reserved'}]};
   }
   if(sql.includes("SET state='possibly_written'")){calls.push('JOURNAL_POSSIBLY_WRITTEN');return {rowCount:1,rows:[{attempt_id:params[0],state:'possibly_written'}]};}
   if(sql.includes("SET state='verified'")){calls.push('JOURNAL_VERIFIED');return {rowCount:1,rows:[{attempt_id:params[0],state:'verified'}]};}
   if(sql.includes("SET state='reconcile_required'")){calls.push('JOURNAL_RECONCILIATION');return {rowCount:1,rows:[{attempt_id:params[0],state:'reconcile_required'}]};}
   if(sql==='BEGIN'||sql.startsWith('SET LOCAL')||sql==='ROLLBACK') {calls.push(sql==='BEGIN'?'BEGIN':sql==='ROLLBACK'?'ROLLBACK':'SET_LOCAL');return {};}
   if(sql==='COMMIT'){calls.push('COMMIT');if(commitFailure)throw Error('commit acknowledgment uncertain');return {};}
   if(sql.includes('public.basubasa_attach_image_session_review_v1(')){
     calls.push('SIGNED_SQL');assert.equal(params.length,11);const claims=JSON.parse(params[0]);
     assert.deepEqual(claims.slice(0,6),['basubasa-attachment-v1',purpose==='image'?'post_image':'avatar',OWNER,SESSION,3,observedAttempt]);
     assert.equal(params[1],crypto.createHmac('sha256',Buffer.from(SIGNING_KEY,'hex')).update(params[0]).digest('hex'));
     assert.equal(params[3],observedAttempt);assert.equal(params[4],mediaId);assert.equal(params[5],OWNER);
     assert.equal(params[6],objectKey);assert.equal(params[8],IMAGE_BYTES.length);
     const avatar=purpose==='avatar';
     return {rowCount:1,rows:[{media:{id:mediaId,owner_account_id:OWNER,
       storage_provider:'r2',object_key:objectKey,media_type:'image',mime_type:'image/webp',
       purpose:avatar?'avatar':'post',size_bytes:String(IMAGE_BYTES.length),
       width:avatar?512:640,height:avatar?512:480,status:'ready',
       public_delivery_status:'pending',public_delivery_approved_at:null,
       created_at:'2026-10-20T00:00:00.000Z'}}]};
   }
   assert.fail('Unknown independent DML: '+sql);
  },release(error){calls.push(error?'DISCARD_CONNECTION':'RELEASE_CONNECTION');}};
 }};
 const r2={
  async uploadBuffer({kind,key,buffer}){calls.push('R2_PUT');assert.equal(kind,'images');assert.equal(key,objectKey);
   assert.deepEqual(buffer,IMAGE_BYTES);if(r2Failure)throw Error('Synthetic unknown PUT acknowledgment');
   stored.set(key,Buffer.from(buffer));return {provider:'r2',key};},
  async headObject({kind,key}){calls.push('R2_HEAD');assert.equal(kind,'images');assert.equal(key,objectKey);
   const b=stored.get(key);return {ContentLength:b?.length,ETag:'"isolated-test-etag"',ContentType:'image/webp'};},
  async getObject({kind,key,ifMatch}){calls.push('R2_GET');assert.equal(kind,'images');assert.equal(key,objectKey);
   assert.equal(ifMatch,'"isolated-test-etag"');const b=stored.get(key);
   return {ContentLength:b.length,ETag:'"isolated-test-etag"',ContentType:'image/webp',
     Body:(async function*(){yield b;})()};}
 };
 const assembly=createImageUploadCutoverAssembly({webPool,loginPool,r2,signingKey:SIGNING_KEY});
 const handlers={};
 const router={post(route,...stack){handlers[route]=stack;},get(){},use(){}};
 const fakeMulter=()=>({single:()=>(_req,_res,next)=>next()});fakeMulter.memoryStorage=()=>({});fakeMulter.MulterError=class extends Error{};
 const sharp=()=>({async metadata(){return {format:'webp'};},rotate(){return this;},resize(){return this;},webp(){return this;},
   async toFile(target){firstImagePath=target;await fsp.writeFile(target,IMAGE_BYTES,{mode:0o600});
    return {width:purpose==='avatar'?512:640,height:purpose==='avatar'?512:480};}});
 const fsSource=fs.readFileSync(path.resolve(__dirname,'../backend/routes/media.js'),'utf8');
 assert.match(fsSource,/requireImageReviewCutover\(req\)/);
 // The source release latch is NEVER altered. This VM substitution exercises
 // only the code branch that cannot be entered in deployed Basubasa.
 const root=path.resolve(__dirname,'../backend/routes');
 const mockPath={...path,join(...args){return path.join(args[0]==='/var/tmp/basubasa-media-test'?dir:args[0],...args.slice(1));}};
 const fakeRes={statusCode:200,body:null,headers:{},status(code){this.statusCode=code;return this;},
   json(body){this.body=body;return this;},set(k,v){this.headers[k]=v;return this;}};
 const dependencies={
  'express':{Router:()=>router},'multer':fakeMulter,'sharp':sharp,'crypto':crypto,'fs/promises':fsp,'path':mockPath,
  '../middleware/auth':(req,_res,next)=>{calls.push('REQUIRE_AUTH');req.user=effectivePrincipal;return next();},
  '../middleware/requireUnrestricted':(_req,_res,next)=>{calls.push('UNRESTRICTED');return next();},
  '../middleware/accountUploadLimiter':{limitAccountUpload:()=>(_req,_res,next)=>{calls.push('LEGACY_LIMITER');return next();}},
  '../services/r2AttestedImageRouteReview':{isEnabledFor:()=>true},
  '../services/r2ImageReviewCutoverBinding':require('../backend/services/r2ImageReviewCutoverBinding'),
  '../services/r2Rollout':{shouldUseR2:()=>true},
  '../services/r2FirstMedia':{uploadVerified:async()=>assert.fail('legacy PUT forbidden'),
    cleanupUnreferenced:async()=>assert.fail('legacy cleanup forbidden')},
  '../services/r2Mirror':async()=>assert.fail('legacy mirror forbidden'),
  '../db':{query:async()=>assert.fail('legacy INSERT forbidden')},
  '../services/r2Storage':{},
  '../services/mediaPublicUrl':({id})=>`/api/media/public/${id}`,
  '../services/safeErrorLog':{logError(){}},
  '../services/publicFailure':{imageUploadMessage:()=> 'Image upload failed'},
  '../middleware/optionalAuth':(_req,_res,next)=>next(),
  '../services/publicMediaAccess':{},'../services/publicR2KeyBinding':{},
  '../services/publicR2HeadAttestation':{},'../services/publicR2FinalEligibility':{},
  '../services/reelAudioDeliveryHold':{deliveryHoldClause:''},
  '../services/verifiedPublicR2Image':{getVerifiedPublicImage(){assert.fail('public image delivery forbidden in upload fixture');}},
  '../services/verifiedStoryMedia':{readVerifiedStoryRange(){assert.fail('Story media delivery forbidden in upload fixture');}},
  '../services/privateR2Access':{},'../services/privateR2Range':{planPrivateRange(){},InvalidMediaRange:Error},
  '../services/imageSafetyLimits':require('../backend/services/imageSafetyLimits')
 };
 function mockRequire(id){if(id in dependencies)return dependencies[id];
  if(id==='../services/r2Rollout')return dependencies[id];
  throw Error('Unexpected source module import '+id);}
 const module={exports:{}};
 // Use fake process.env only for the route; no test-side feature flag is set in the real module.
 vm.runInNewContext('(function(require,module,exports,process,console){'+fsSource+'\n})',{}, {filename:path.join(root,'media.js')})(mockRequire,module,module.exports,
  {env:{NODE_ENV:'test',PUBLIC_BASE_URL:'https://example.invalid'}},{warn(){},error(){}});
 const route=purpose==='avatar'?'/avatar':'/image';
 const req={headers:{authorization:'Bearer synthetic-test-only'},app:{locals:{basubasaImageCutoverAssembly:assembly}},
   file:{buffer:Buffer.from('input from synthetic multipart parser')}};
 let returnedNext=false;
 async function run(){
  const stack=handlers[route];assert.equal(stack.length,5);
  const dispatch=async i=>{
   if(i>=stack.length){returnedNext=true;return;}
   let nextCall;
   const next=()=>{nextCall=dispatch(i+1);return nextCall;};
   await stack[i](req,fakeRes,next);
   if(nextCall)await nextCall;
  };
  await dispatch(0);return fakeRes;
 }
 function finish(){return fsp.rm(dir,{force:true,recursive:true});}
 return {run,req,fakeRes,calls,finish,getMediaId:()=>mediaId,getPath:()=>firstImagePath,
   setMediaId(v){mediaId=v;},getAttempt:()=>observedAttempt,
   getObjectKey:()=>objectKey,
   getStored:()=>stored,
   getReleased:()=>calls.filter(c=>c==='RELEASE_CONNECTION'||c==='DISCARD_CONNECTION')};
}
// Observe only source-locked gate. Its production release bit is required false.
test('actual source release latch stays false',()=>{
 assert.equal(isEnabledFor({cloudFirst:true,accountId:OWNER,accountType:'normal'}),false);
});
for(const purpose of ['image','avatar']) {
 test(`assembled ${purpose}: quota -> private R2 readback -> signed SQL COMMIT -> pending 201`,async()=>{
  const f=await createFixture({purpose});
  try{
   const res=await f.run();
   assert.equal(res.statusCode,201);
   assert.equal(res.body.success,true);
   assert.equal(res.body.media.reviewStatus,'pending');
   assert.equal(res.body.media.status,'ready');
   assert.equal(res.body.media.url.startsWith('/api/media/public/'),true);
   assert.equal(res.body.media.ownerPreviewUrl.startsWith('https://example.invalid/api/media/r2/'),true);
   const events=f.calls;
   assert.ok(events.indexOf('WEB_QUOTA')<events.indexOf('JOURNAL_RESERVED'));
   assert.ok(events.indexOf('JOURNAL_RESERVED')<events.indexOf('JOURNAL_POSSIBLY_WRITTEN'));
   assert.ok(events.indexOf('JOURNAL_POSSIBLY_WRITTEN')<events.indexOf('R2_PUT'));
   assert.ok(events.indexOf('R2_GET')<events.indexOf('JOURNAL_VERIFIED'));
   assert.ok(events.indexOf('JOURNAL_VERIFIED')<events.indexOf('SIGNED_SQL'));
   assert.ok(events.indexOf('SIGNED_SQL')<events.indexOf('COMMIT'));
   assert.equal(events.filter(x=>x==='R2_PUT').length,1);
   assert.equal(events.filter(x=>x==='SIGNED_SQL').length,1);
   assert.equal(events.includes('LEGACY_LIMITER'),false);
   assert.equal(f.getReleased().at(-1),'DISCARD_CONNECTION');
  }finally{await f.finish();}
 });
 test(`assembled ${purpose}: quota denies before file generation, journal or R2`,async()=>{
  const f=await createFixture({purpose,quotaAllowed:false});
  try{
   const res=await f.run();assert.equal(res.statusCode,429);
   assert.ok(f.calls.includes('WEB_QUOTA'));
   assert.equal(f.calls.includes('JOURNAL_RESERVED'),false);
   assert.equal(f.calls.includes('R2_PUT'),false);
   assert.equal(f.getPath(),undefined);
  }finally{await f.finish();}
 });
 test(`assembled ${purpose}: lost PUT acknowledgment is 409 with durable reconciliation and no cleanup`,async()=>{
  const f=await createFixture({purpose,r2Failure:true});
  try{
   const res=await f.run();assert.equal(res.statusCode,409);
   assert.equal(res.body.code,'R2_UPLOAD_RECONCILIATION_REQUIRED');
   assert.ok(f.calls.includes('JOURNAL_RECONCILIATION'));
   assert.equal(f.calls.includes('SIGNED_SQL'),false);
   assert.equal(f.calls.filter(x=>x==='R2_PUT').length,1);
  }finally{await f.finish();}
 });
 test(`assembled ${purpose}: lost COMMIT acknowledgment is 409, discarded session, no second PUT`,async()=>{
  const f=await createFixture({purpose,commitFailure:true});
  try{
   const res=await f.run();assert.equal(res.statusCode,409);
   assert.equal(res.body.code,'R2_UPLOAD_RECONCILIATION_REQUIRED');
   assert.equal(f.calls.filter(x=>x==='R2_PUT').length,1);
   assert.equal(f.calls.filter(x=>x==='SIGNED_SQL').length,1);
   assert.ok(f.calls.includes('DISCARD_CONNECTION'));
  }finally{await f.finish();}
 });
}
test('assembled image invalid authenticated session never reserves or contacts R2',async()=>{
 const f=await createFixture({purpose:'image',principal:{id:OWNER,accountType:'normal',authVersion:3,sessionId:'not-a-valid-session'}});
 try{
  const res=await f.run();assert.equal(res.statusCode,401);
  assert.equal(f.calls.includes('WEB_QUOTA'),false);
  assert.equal(f.calls.includes('JOURNAL_RESERVED'),false);
  assert.equal(f.calls.includes('R2_PUT'),false);
 }finally{await f.finish();}
});
test('anonymous avatar denied before quota, disk, journal and R2',async()=>{
 const f=await createFixture({purpose:'avatar',principal:{id:OWNER,accountType:'anonymous',authVersion:3,sessionId:SESSION}});
 try{
  const res=await f.run();assert.equal(res.statusCode,403);
  assert.equal(f.calls.includes('WEB_QUOTA'),false); // rejects before quota
  assert.equal(f.calls.includes('JOURNAL_RESERVED'),false);
  assert.equal(f.calls.includes('R2_PUT'),false);
 }finally{await f.finish();}
});
