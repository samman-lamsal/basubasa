"use strict";
// Real Express/JWT and application middleware; synthetic database/storage only.
// No db.js, .env, provider clients, migrations or real storage are loaded.
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const crypto=require('node:crypto'),{Readable}=require('node:stream');
const root=path.join(__dirname,'..');
const deps=path.resolve(root,'backend/node_modules');
const express=require(path.join(deps,'express'));
const jwt=require(path.join(deps,'jsonwebtoken'));
process.env.BASUBASA_MEDIA_REVIEW_KEY_HEX=crypto.randomBytes(32).toString('hex');
const secret=crypto.randomBytes(48).toString('hex'); // ephemeral synthetic fixture
const id=n=>`10000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const bytes=Buffer.from('synthetic scanner-approved bytes');
const digest=crypto.createHash('sha256').update(bytes).digest('hex');
function load(relative,imports,env={}){
 const m={exports:{}};
 vm.runInNewContext(fs.readFileSync(path.join(root,relative),'utf8'),{
  module:m,exports:m.exports,require:name=>{assert(Object.hasOwn(imports,name),`unexpected import ${name}`);return imports[name];},
  process:{env:{JWT_ACCESS_SECRET:secret,...env}},console:{error(){}},Date,Error
 },{filename:relative});return m.exports;
}
async function fixture(options={}){
 const calls=[],state={approval:'pending',audits:0};let pending,sessionChecks=0;
 const media={id:id(1),owner_account_id:id(2),storage_provider:'r2',status:'ready',deleted_at:null,
  public_delivery_status:'pending',public_delivery_approved_at:null,object_key:`avatars/${id(1)}.webp`,
  purpose:'avatar',media_type:'image',mime_type:'image/webp',size_bytes:bytes.length,owner_status:'active',owner_deactivated_at:null,owner_deletion_requested_at:null,attached:true};
 const account={account_type:'normal',auth_version:7,status:options.status||'active',email_verified_at:new Date()};
 const client={release(discard){calls.push(discard?'discard':'release');},async query(sql,args){
  if(sql.startsWith('SET LOCAL '))return {};
  if(sql==='SET TRANSACTION ISOLATION LEVEL READ COMMITTED')return {};
  if(sql.includes('basubasa_media_review_authorize_v1')){
   calls.push('locked-accounts');const proof=JSON.parse(args[0]);assert.deepEqual(proof.slice(1,6),[id(3),id(4),7,id(1),'approve']);
   if(options.lockPermission||options.demoted)throw Object.assign(Error('synthetic denial'),{code:'42501'});
   calls.push('locked-session');sessionChecks++;
   if(options.revokedInTransaction)throw Object.assign(Error('synthetic revocation'),{code:'42501'});
   return {rowCount:1,rows:[{result:{outcome:'ok',ownerAccountId:id(2)}}]};
  }
  if(sql.includes('basubasa_media_review_live_v1')){calls.push('locked-session');sessionChecks++;return {rowCount:1,rows:[{live:!(options.revokedInTransaction||(options.expiresDuringRead&&sessionChecks===2))}]};}
  if(sql.startsWith('SELECT owner_account_id'))return {rowCount:1,rows:[{owner_account_id:id(2)}]};
  if(sql.includes('FROM public.accounts')){
   calls.push('locked-accounts');assert.deepEqual(Array.from(args[0]),[id(2),id(3)]);
   if(options.lockPermission)throw Object.assign(Error('synthetic denied'),{code:'42501'});
   return {rowCount:2,rows:[{id:id(2)},{id:id(3),role:options.demoted?'user':'moderator',status:'active',auth_version:7,email_verified_at:new Date(),deactivated_at:null,deletion_requested_at:null}]};
  }
  if(sql.includes('FROM public.sessions')){
   calls.push('locked-session');sessionChecks++;
   const denied=options.revokedInTransaction||(options.expiresDuringRead&&sessionChecks===2);
   return {rowCount:denied?0:1,rows:denied?[]:[{id:id(4)}]};
  }
  if(sql==='BEGIN'){calls.push('begin');pending={...state};return {};}
  if(sql==='ROLLBACK'){calls.push('rollback');pending=null;return {};}
  if(sql==='COMMIT'){calls.push('commit');Object.assign(state,pending);pending=null;return {};}
  if(sql.includes('FROM media_assets m'))return {rowCount:1,rows:[{...media,owner_account_id:options.ownerChanged?id(5):id(2),public_delivery_status:state.approval}]};
  if(sql.includes('FROM media_safety_jobs j'))return {rowCount:options.noScan?0:1,rows:options.noScan?[]:[{content_sha256:digest}]};
  if(sql.includes('UPDATE media_assets')){calls.push('update');pending.approval=args[1]==='approve'?'approved':'rejected';return {rowCount:1,rows:[{public_delivery_approved_at:new Date()}]};}
  if(sql.includes('INSERT INTO media_delivery_reviews')){calls.push('audit');assert.equal(args[2],id(3));if(options.auditFailure)throw Error('synthetic database failure');pending.audits++;return {rowCount:1};}
  throw Error('Unexpected transaction query');
 }};
 const pool={connect:async()=>client,query:async(sql,args)=>{
  assert.match(sql,/SELECT role, status/);assert.equal(args[0],id(3));calls.push('role');
  return {rowCount:1,rows:[{role:options.role||'moderator',status:account.status}]};
 }};
 const log={'../services/safeErrorLog':{logError(){}}};
 const authImports={...log,jsonwebtoken:jwt,'../db':pool,
  '../services/accessTokenPolicy':require('../backend/services/accessTokenPolicy'),
  '../services/suspension':{normalizeExpiredSuspension:async(_db,_id,a)=>a},
  '../services/readCapability':{signedRead:async(_db,{user,operation})=>{
   calls.push('session');assert.equal(operation,'account');assert.equal(user.id,id(3));assert.equal(user.sessionId,id(4));
   return options.revoked?{outcome:'denied'}:{outcome:'ok',account:{...account,auth_version:options.stale?8:7}};
  }}
 };
 const auth=load('backend/middleware/auth.js',authImports);
 const optionalAuth=load('backend/middleware/optionalAuth.js',authImports);
 const moderator=load('backend/middleware/requireModerator.js',{...log,'../db':pool});
 const head={ContentLength:bytes.length,ContentType:'image/webp',ETag:'"synthetic"'};
 const r2={headObject:async()=>head,getObject:async()=>({...head,Body:Readable.from([bytes])})};
 const router=load('backend/routes/mediaReview.js',{...log,express,'node:crypto':crypto,'../db':pool,
  '../services/mediaReviewAuthorization':require('../backend/services/mediaReviewAuthorization'),
  '../services/mediaFlagOverride':require('../backend/services/mediaFlagOverride'),
  '../services/storyReviewEligibility':{pendingStoryVideoSQL:'FALSE'},
  '../services/mutedRenditionReviewEligibility':{reviewableMutedRenditionSQL:'FALSE'},
  '../services/r2Storage':r2,
  '../services/r2ImageReviewDigest':require('../backend/services/r2ImageReviewDigest'),
  '../services/r2VideoReviewDigest':require('../backend/services/r2VideoReviewDigest'),
  '../services/localMediaReviewIntegrity':async()=>{throw Error('local media absent');},
  '../services/reviewMediaStorageBinding':require('../backend/services/reviewMediaStorageBinding'),
  '../middleware/auth':auth,'../middleware/requireModerator':moderator,
  '../services/independentMediaReview':()=>false
 },{BASUBASA_REQUIRE_INDEPENDENT_MEDIA_REVIEW:'1'}); // TC63: approval requires the explicit independent-review policy flag
 let deliveryReads=0,deliveryLookups=0;
 const deliveryR2={headObject:async()=>head,getObject:async()=>{
  deliveryReads++;
  if(options.revokeDuringDelivery)state.approval='rejected';
  return {...head,Body:Readable.from([options.corruptDelivery?Buffer.alloc(bytes.length):bytes])};
 },createSignedReadUrl:async()=>{throw Error('Public images must never redirect');}};
 // Registration needs a middleware function; uploads are never requested.
 const uploadStub=()=>({single:()=> (_req,_res,next)=>next()});
 uploadStub.memoryStorage=()=>({});uploadStub.MulterError=class extends Error {};
 const publicRouter=load('backend/routes/media.js',{
  ...log,express,multer:uploadStub,sharp:()=>{throw Error('Upload forbidden');},crypto,
  'fs/promises':{},path,
  '../services/publicFailure':{imageUploadMessage:()=> 'Unavailable'},
  '../middleware/auth':auth,'../middleware/optionalAuth':optionalAuth,
  '../middleware/requireUnrestricted':(_req,_res,next)=>next(),
  '../middleware/accountUploadLimiter':{limitAccountUpload:()=> (_req,_res,next)=>next()},
  '../db':{query:async()=>({rowCount:state.approval==='approved'&&state.audits===1?1:0})},
  '../services/publicMediaAccess':{findPublicMedia:async()=>{
   deliveryLookups++;
   return state.approval==='approved'&&state.audits===1?
    {...media,owner_is_private:false,image_scan_sha256:digest}:null;
  }},
  '../services/r2Storage':deliveryR2,
  '../services/reelAudioDeliveryHold':{deliveryHoldClause:()=>''},
  '../services/privateR2Access':()=>{throw Error('Private preview not under test');},
  '../services/privateR2Range':{planPrivateRange(){throw Error('Not under test');},InvalidMediaRange:class extends Error{}},
  // media.js now also serves verified Story video ranges; that path is not under test here.
  '../services/verifiedStoryMedia':{readVerifiedStoryRange(){throw Error('Story media not under test');}},
  // Authenticated delivery re-validates the viewer's signed session (media.js:920) with the same capability.
  '../services/readCapability':authImports['../services/readCapability'],
  '../services/r2Mirror':()=>{throw Error('Writes forbidden');},
  '../services/r2FirstMedia':{uploadVerified(){throw Error('Writes forbidden');},cleanupUnreferenced(){throw Error('Writes forbidden');}},
  '../services/mediaPublicUrl':()=>{throw Error('Upload forbidden');},
  '../services/r2AttestedImageRouteReview':{isEnabledFor:()=>false},
  '../services/r2ImageReviewCutoverBinding':{requireImageReviewCutover(){throw Error('Cutover forbidden');}},
  ...Object.fromEntries(['publicR2KeyBinding','publicR2HeadAttestation','publicR2FinalEligibility','verifiedPublicR2Image','imageSafetyLimits']
   .map(name=>['../services/'+name,require('../backend/services/'+name)]))
 },{NODE_ENV:'test',BASUBASA_PUBLIC_R2_DELIVERY:'1'});
 const app=express();app.use(express.json());app.use('/review',router);app.use('/media',publicRouter);
 const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
 return {calls,state,async request(token){
  const response=await fetch(`http://127.0.0.1:${server.address().port}/review/${id(1)}/approve`,{
   method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:'{}'});
  return {status:response.status,body:await response.json()};
 },get deliveryReads(){return deliveryReads;},get deliveryLookups(){return deliveryLookups;},async delivery(accessToken){
  const response=await fetch(`http://127.0.0.1:${server.address().port}/media/public/${id(1)}`,{
   headers:accessToken===undefined?{}:{authorization:`Bearer ${accessToken}`},redirect:'manual'});
  return {status:response.status,headers:response.headers,bytes:Buffer.from(await response.arrayBuffer())};
 },close:()=>new Promise((resolve,reject)=>{server.close(e=>e?reject(e):resolve());server.closeAllConnections();})};
}
function token(overrides={},key=secret){return jwt.sign({sub:id(3),sessionId:id(4),authVersion:7,exp:Math.floor(Date.now()/1000)+60,...overrides},key,{algorithm:'HS256'});}
async function withFixture(options,run){const f=await fixture(options);try{await run(f);}finally{await f.close();}}
test('real JWT middleware authorizes moderator approval with atomic audit and verified bytes',async()=>withFixture({},async f=>{
 const r=await f.request(token());assert.equal(r.status,200);assert.equal(r.body.approved,true);
 assert.deepEqual(f.calls,['session','role','begin','locked-accounts','locked-session','locked-session','update','audit','commit','release']);
 const delivered=await f.delivery();assert.equal(delivered.status,200);assert.deepEqual(delivered.bytes,bytes);
 assert.equal(delivered.headers.get('cache-control'),'private, no-store, max-age=0, must-revalidate'); // media.js:734 (stricter than before)
 assert.equal(delivered.headers.get('content-type'),'image/webp');
 assert.equal(delivered.headers.get('x-content-type-options'),'nosniff');
 assert.equal(delivered.headers.get('location'),null);
}));
test('tampered, expired, malformed and sessionless JWTs never reach review transaction',async()=>withFixture({},async f=>{
 for(const value of [token({},crypto.randomBytes(48).toString('hex')),token({exp:1}),'not-a-jwt',token({sessionId:undefined})]){
  assert.equal((await f.request(value)).status,401);
 }assert.deepEqual(f.calls,[]);assert.equal(f.state.approval,'pending');
}));
test('revoked session and stale auth version deny before moderator lookup',async()=>{
 for(const options of [{revoked:true},{stale:true}])await withFixture(options,async f=>{
  assert.equal((await f.request(token())).status,401);assert.deepEqual(f.calls,['session']);
 });
});
test('suspended and restricted actors cannot approve',async()=>{
 for(const status of ['suspended','restricted'])await withFixture({status},async f=>{
  assert.equal((await f.request(token())).status,403);assert(!f.calls.includes('begin'));
 });
});
test('non-moderator cannot approve even with valid JWT and active session',async()=>withFixture({role:'user'},async f=>{
 assert.equal((await f.request(token())).status,403);assert(!f.calls.includes('begin'));
}));
test('missing scanner proof denies approval without writing or audit',async()=>withFixture({noScan:true},async f=>{
 assert.equal((await f.request(token())).status,409);assert(!f.calls.includes('update'));assert.equal(f.state.approval,'pending');
}));
test('audit failure rolls back publication despite valid moderator JWT',async()=>withFixture({auditFailure:true},async f=>{
 assert.equal((await f.request(token())).status,503);assert(f.calls.includes('rollback'));assert.equal(f.state.approval,'pending');assert.equal(f.state.audits,0);
}));
test('demotion or session revocation after middleware denies publication in transaction',async()=>{
 for(const options of [{demoted:true},{revokedInTransaction:true}])await withFixture(options,async f=>{
  assert.equal((await f.request(token())).status,503);assert(f.calls.includes('rollback'));
  assert(!f.calls.includes('update'));assert.equal(f.state.approval,'pending');
 });
});
test('permission denial, ownership change and expiry during storage read fail closed',async()=>{
 for(const options of [{lockPermission:true},{ownerChanged:true},{expiresDuringRead:true}])await withFixture(options,async f=>{
  assert.equal((await f.request(token())).status,503);assert(f.calls.includes('rollback'));
  assert(!f.calls.includes('audit'));assert.equal(f.state.approval,'pending');
 });
});

test('public HTTP denies pending approval, then delivers after committed approval with genuine optional JWT',async()=>withFixture({},async f=>{
 assert.equal((await f.delivery()).status,404);assert.equal(f.deliveryReads,0);
 assert.equal((await f.request(token())).status,200);
 const r=await f.delivery(token());assert.equal(r.status,200);assert.deepEqual(r.bytes,bytes);
 assert.equal(f.deliveryReads,1);assert.equal(f.state.audits,1);
}));

test('invalid optional JWT is rejected before public eligibility or storage',async()=>withFixture({},async f=>{
 assert.equal((await f.request(token())).status,200);
 for(const value of ['malformed',token({exp:1}),token({sessionId:undefined}),token({},crypto.randomBytes(48).toString('hex'))]){
  assert.equal((await f.delivery(value)).status,401);
 }
 assert.equal(f.deliveryLookups,0);assert.equal(f.deliveryReads,0);
}));

test('revoked optional session cannot fall back to anonymous public access',async()=>withFixture({revoked:true},async f=>{
 f.state.approval='approved';f.state.audits=1; // Previously committed synthetic approval.
 assert.equal((await f.delivery(token())).status,401);
 assert.equal(f.deliveryLookups,0);assert.equal(f.deliveryReads,0);
}));

test('audit rollback leaves public HTTP inaccessible',async()=>withFixture({auditFailure:true},async f=>{
 assert.equal((await f.request(token())).status,503);
 assert.equal((await f.delivery()).status,404);assert.equal(f.deliveryReads,0);
}));

test('revocation during GET prevents public HTTP bytes despite completed digest read',async()=>withFixture({revokeDuringDelivery:true},async f=>{
 assert.equal((await f.request(token())).status,200);
 const r=await f.delivery();assert.equal(r.status,404);assert.equal(f.deliveryReads,1);
 assert.equal(r.bytes.equals(bytes),false);assert.equal(r.headers.get('location'),null);
 assert.equal(f.deliveryLookups,2);
}));

test('same-size replacement fails actual public HTTP without redirect',async()=>withFixture({corruptDelivery:true},async f=>{
 assert.equal((await f.request(token())).status,200);
 const r=await f.delivery();assert.equal(r.status,503);assert.equal(r.bytes.equals(bytes),false);
 assert.equal(r.headers.get('location'),null);
}));
