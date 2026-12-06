 "use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const path=require("node:path");
const Module=require("node:module");
const crypto=require("node:crypto");
const root=path.resolve(__dirname,"..");
const A="11111111-1111-4111-8111-111111111111";
const SESSION="22222222-2222-4222-8222-222222222222";
const REPORT="33333333-3333-4333-8333-333333333333";
const OTHER="44444444-4444-4444-8444-444444444444";
const principal={id:A,sessionId:SESSION,authVersion:2,accountType:"normal"};
const rights=require("../backend/services/rightsReviewTransaction");
function response(){
  return {statusCode:200,headers:{},set(a,b){if(typeof a==="object")Object.assign(this.headers,a);else this.headers[a]=b;return this;},
    status(n){this.statusCode=n;return this;},json(v){this.body=v;return this;}};
}
function load(rel,dependencies){
  const target=path.resolve(root,rel);
  const old=Module._load;
  Module._load=function(name,parent,main){
    if(parent?.filename===target&&Object.hasOwn(dependencies,name))return dependencies[name];
    return old.apply(this,arguments);
  };
  try{delete require.cache[target];return require(target);}
  finally{Module._load=old;delete require.cache[target];}
}
function mockClient({fail,denyAfter=false}={}){
  const calls=[],released=[];
  const client={
    async query(sql,args){
      calls.push({sql,args});
      if(sql===fail)throw Error("synthetic "+sql+" failed");
      if(sql==="BEGIN"||sql==="COMMIT"||sql==="ROLLBACK"||sql.startsWith("SET LOCAL"))return {rowCount:0,rows:[]};
      if(sql.includes("SELECT email, password_hash") && sql.includes("FOR UPDATE"))
        return {rowCount:1,rows:[{email:"first@example.test",password_hash:"hash",auth_version:2,email_verified_at:"verified",status:"active"}]};
      if(sql.startsWith("SELECT 1 FROM accounts"))return {rowCount:0,rows:[]};
      if(sql.includes("COUNT(*) FILTER"))return {rowCount:1,rows:[{recent:0,daily:0}]};
      if(sql.startsWith("SELECT id, email, password_hash"))return {rowCount:1,rows:[{email:"first@example.test",password_hash:"hash",auth_version:2,email_verified_at:"verified",status:"active"}]};
      if(sql.startsWith("SELECT account_id FROM email_change_requests"))return {rowCount:1,rows:[{account_id:A}]};
      if(sql.startsWith("SELECT email, auth_version"))return {rowCount:1,rows:[{email:"first@example.test",auth_version:2,email_verified_at:"verified",status:"active"}]};
      if(sql.includes("SELECT original_email, new_email"))return {rowCount:1,rows:[{original_email:"first@example.test",new_email:"next@example.test",account_auth_version:2}]};
      if(sql.includes("FROM public.basubasa_story_reports")&&sql.includes("FOR UPDATE"))
        return {rowCount:1,rows:[{owner_account_id:OTHER,story_id_snapshot:REPORT,media_id:REPORT,status:"pending"}]};
      if(sql.includes("SELECT pg_advisory"))return {rowCount:1,rows:[]};
      if(sql.includes("count(*)::int"))return {rowCount:1,rows:[{n:0}]};
      if(sql.includes("INSERT INTO public.basubasa_story_reports"))return {rowCount:1,rows:[{id:REPORT,story_id_snapshot:REPORT,status:"pending",created_at:"date"}]};
      if(sql.includes("INSERT INTO public.basubasa_story_report_events"))return {rowCount:1,rows:[]};
      if(sql.startsWith("SELECT id,media_id,deleted_at"))return {rowCount:1,rows:[{id:REPORT,media_id:REPORT,deleted_at:null}]};
      if(sql.includes("FROM public.accounts")&&sql.includes("FOR UPDATE"))return {rowCount:1,rows:[{id:A}]};
      if(sql.includes("COUNT(*)::int"))return {rowCount:1,rows:[{n:0}]};
      if(sql.includes("UPDATE public.story_video_upload_intents"))return {rowCount:1,rows:[{media_id:REPORT}]};
      return {rowCount:1,rows:[]};
    },release(error){released.push(error);}
  };
  return {client,calls,released};
}
test("real rights transaction discards uncertain COMMIT without ROLLBACK",async()=>{
  const c=mockClient({fail:"COMMIT"});
  await assert.rejects(rights({connect:async()=>c.client},async()=>({abort:false}),"abort"),/synthetic COMMIT/);
  assert.equal(c.calls.some(x=>x.sql==="ROLLBACK"),false);
  assert(c.released[0] instanceof Error);
});
test("real rights transaction rolls back explicit abort and releases cleanly",async()=>{
  const c=mockClient();
  const output=await rights({connect:async()=>c.client},async()=>({abort:true,status:409}),"abort");
  assert.equal(output.status,409);assert.equal(c.calls.at(-1).sql,"ROLLBACK");
  assert.equal(c.released[0],null);
});
function emailFixture({fail,deny=false,lateDeny=false,suppress,expireAtEnd=false,badThrottle=false}={}){
  const c=mockClient({fail});let checks=0;
  const query=c.client.query.bind(c.client);
  c.client.query=async(sql,args)=>{
    if((suppress==='request'&&sql.includes('INSERT INTO email_change_requests')) ||
       (suppress==='account'&&sql.includes('UPDATE accounts')) ||
       (suppress==='token'&&sql.includes('UPDATE email_change_requests'))){
      c.calls.push({sql,args});return {rowCount:0,rows:[]};
    }
    if(sql.includes('COUNT(*) FILTER')&&badThrottle){c.calls.push({sql,args});return {rowCount:1,rows:[{recent:null,daily:0}]};}
    if(sql.includes('SELECT 1 FROM email_change_requests')){
      c.calls.push({sql,args});assert(sql.includes('expires_at > clock_timestamp()'));
      return {rowCount:expireAtEnd?0:1,rows:expireAtEnd?[]:[{}]};
    }
    return query(sql,args);
  };
  const routes={};const router={post(u,...handlers){routes[u]=handlers.at(-1);}};
  const pool={connect:async()=>c.client,query:async(sql,args)=>c.client.query(sql,args)};
  const loaded=load("backend/routes/emailChange.js",{
    "express":{Router:()=>router},
    "bcrypt":{compare:async()=>true},
    "express-rate-limit":{rateLimit:()=>function(req,res,next){next();}},
    "../services/safeErrorLog":{logError(){}},
    "../db":pool,
    "../services/commentV2AccountScopedGate":async()=>{},
    "../middleware/auth":(req,res,next)=>next(),
    "../services/email":{sendEmailChangeVerification:async()=>{},sendEmailChangeNotice:async()=>{}},
    "../services/emailOutbox":{queueEnabled:()=>false,queueEmailTx:async()=>{}},
    "../services/rightsReviewTransaction":rights,
    "../services/moderationActorTransactionGuard":require("../backend/services/moderationActorTransactionGuard"),
    "../services/accountWriterTransaction":{authorize:async(client,ids,auth)=>{
      assert.deepEqual(ids,[A]);assert.equal(auth.user.sessionId,SESSION);
      checks++;if(deny)throw Object.assign(Error("revoked"),{code:"SOCIAL_AUTHORIZATION_DENIED"});
      return async()=>{checks++;if(lateDeny)throw Object.assign(Error("expired"),{code:"SOCIAL_AUTHORIZATION_DENIED"});};
    }}
  });
  assert(loaded);return {routes,c,checks:()=>checks};
}
test("email request rechecks authenticated session before COMMIT",async()=>{
  const f=emailFixture(),res=response();
  await f.routes["/request"]({user:principal,body:{newEmail:"next@example.test",currentPassword:"pw"}},res);
  assert.equal(res.statusCode,202);assert.equal(f.checks(),2);
  assert.equal(f.c.calls.at(-1).sql,"COMMIT");assert.equal(f.c.released[0],null);
});
test("email request blocks revoked session before token writes",async()=>{
  const f=emailFixture({deny:true}),res=response();
  await f.routes["/request"]({user:principal,body:{newEmail:"next@example.test",currentPassword:"pw"}},res);
  assert.equal(res.statusCode,401);
  assert(!f.c.calls.some(x=>x.sql.includes("INSERT INTO email_change_requests")));
  assert.equal(f.c.calls.at(-1).sql,"ROLLBACK");
});
test("email request rejects session expiry before COMMIT",async()=>{
  const f=emailFixture({lateDeny:true}),res=response();
  await f.routes["/request"]({user:principal,body:{newEmail:"next@example.test",currentPassword:"pw"}},res);
  assert.equal(res.statusCode,401);
  assert.equal(f.c.calls.at(-1).sql,"ROLLBACK");
  assert(!f.c.calls.some(x=>x.sql==="COMMIT"));
});
test("email confirm discards uncertain COMMIT and does not roll back",async()=>{
  const f=emailFixture({fail:"COMMIT"}),res=response();
  await f.routes["/confirm"]({body:{token:"a".repeat(64)}},res);
  assert.equal(res.statusCode,500);
  assert(!f.c.calls.some(x=>x.sql==="ROLLBACK"));
  assert(f.c.released[0] instanceof Error);
});

test('email request cannot acknowledge a missing token insert or unavailable throttle',async()=>{
  for(const options of [{suppress:'request'},{badThrottle:true}]){
    const f=emailFixture(options),res=response();
    await f.routes['/request']({user:principal,body:{newEmail:'next@example.test',currentPassword:'pw'}},res);
    assert.equal(res.statusCode,500);assert.equal(f.c.calls.at(-1).sql,'ROLLBACK');
    assert(!f.c.calls.some(x=>x.sql==='COMMIT'));
  }
});
test('email confirmation cannot acknowledge a suppressed account or token update',async()=>{
  for(const suppress of ['account','token']){
    const f=emailFixture({suppress}),res=response();
    await f.routes['/confirm']({body:{token:'a'.repeat(64)}},res);
    assert.equal(res.statusCode,500);assert.equal(f.c.calls.at(-1).sql,'ROLLBACK');
    assert(!f.c.calls.some(x=>x.sql==='COMMIT'));
  }
});
test('email confirmation final wall-clock expiry rolls back all changes',async()=>{
  const f=emailFixture({expireAtEnd:true}),res=response();
  await f.routes['/confirm']({body:{token:'a'.repeat(64)}},res);
  assert.equal(res.statusCode,400);assert.equal(f.c.calls.at(-1).sql,'ROLLBACK');
  assert(!f.c.calls.some(x=>x.sql==='COMMIT'));
});
function reportsFixture({deny=false,fail,moderatorDemoted=false,moderatorRevoked=false,
  moderatorLateDemoted=false,moderatorLateRevoked=false}={}){
  const c=mockClient({fail}),routes={};let checks=0,modAccountChecks=0,modSessionChecks=0;
  const query=c.client.query.bind(c.client);
  c.client.query=async(sql,args)=>{
    if(sql.includes("basubasa_lock_account_for_share")){
      c.calls.push({sql,args});modAccountChecks++;
      return {rowCount:1,rows:[{id:A,role:(moderatorDemoted||(moderatorLateDemoted&&modAccountChecks>=2))?"normal":"moderator",
        status:"active",auth_version:2,deactivated_at:null,deletion_requested_at:null}]};
    }
    if(sql.includes("basubasa_lock_session_for_share")){
      c.calls.push({sql,args});modSessionChecks++;
      return (moderatorRevoked||(moderatorLateRevoked&&modSessionChecks>=2))
        ?{rowCount:0,rows:[]}:{rowCount:1,rows:[{id:SESSION}]};
    }
    return query(sql,args);
  };
  const makeRouter=()=>({use(){},get(u,...x){routes["GET "+u]=x.at(-1);},post(u,...x){routes[u]=x.at(-1);}});
  load("backend/routes/storyReports.js",{
    "express":{Router:makeRouter},"../db":{connect:async()=>c.client,query:async(...args)=>c.client.query(...args)},
    "../services/safeErrorLog":{logError(){}},
    "../middleware/auth":()=>{},"../middleware/requireModerator":()=>{},
    "../services/storyAccess":{UUID:/^[a-f0-9-]{36}$/i,visibleStory:async()=>({account_id:OTHER,media_id:REPORT}),visibleHighlightStory:async()=>({account_id:OTHER,media_id:REPORT})}, // in-transaction recheck binds to the locked media
    "../services/storyReportEvidenceAdmission":{admitStoryReportEvidence:async()=>({allowed:true,mediaId:REPORT,ownerId:OTHER})},
    "../services/rightsReviewTransaction":rights,
    "../services/moderationActorTransactionGuard":require("../backend/services/moderationActorTransactionGuard"),
    "../services/accountWriterTransaction":{authorize:async(client,ids,auth)=>{
      assert.deepEqual(ids,[A]);assert.equal(auth.user.sessionId,SESSION);checks++;
      if(deny)throw Object.assign(Error("expired"),{code:"SOCIAL_AUTHORIZATION_DENIED"});
      return async()=>{checks++;};
    }}
  });
  return {c,routes,checks:()=>checks,modAccountChecks:()=>modAccountChecks,
    modSessionChecks:()=>modSessionChecks};
}
test("Story report public intake rechecks session inside report transaction",async()=>{
  const f=reportsFixture(),res=response();
  await f.routes["/"]({user:principal,body:{storyId:REPORT,reason:"spam"}},res);
  assert.equal(res.statusCode,201);assert.equal(f.checks(),2);
  assert.equal(f.c.calls.at(-1).sql,"COMMIT");
});
test("Story report revoked session never admits evidence or writes report",async()=>{
  const f=reportsFixture({deny:true}),res=response();
  await f.routes["/"]({user:principal,body:{storyId:REPORT,reason:"spam"}},res);
  assert.equal(res.statusCode,401);
  assert(!f.c.calls.some(x=>x.sql.includes("INSERT INTO public.basubasa_story_reports")));
  assert.equal(f.c.calls.at(-1).sql,"ROLLBACK");
});
test("Moderator action uncertain COMMIT discards connection",async()=>{
  const f=reportsFixture({fail:"COMMIT"}),res=response();
  await f.routes["/:reportId/:action"]({user:principal,moderator:{accountId:A,role:"moderator"},params:{reportId:REPORT,action:"claim"},body:{}},res);
  assert.equal(res.statusCode,503);
  assert(!f.c.calls.some(x=>x.sql==="ROLLBACK"));
  assert(f.c.released[0] instanceof Error);
});

const vm=require("node:vm");
const fs=require("node:fs");
function videoFixture({revoked=false,lostCommit=false,rollbackFail=false}={}){
  const calls=[],released=[],routes={};let reads=0;
  const videoClient={
    async query(sql,args){
      calls.push({sql,args});
      if(sql==="BEGIN"||sql.startsWith("SET LOCAL"))return {rowCount:1,rows:[]};
      if(sql==="ROLLBACK"){if(rollbackFail)throw Error("ROLLBACK failed");return {rowCount:1,rows:[]};}
      if(sql==="COMMIT"){if(lostCommit)throw Error("COMMIT acknowledgement lost");return {rowCount:1,rows:[]};}
      if(sql.includes("FOR NO KEY UPDATE"))return {rowCount:1,rows:[{id:A}]};
      if(sql.includes("basubasa_lock_session_for_share"))return {rowCount:1,rows:[{id:SESSION}]};
      if(sql.includes("SELECT id FROM public.accounts"))return {rowCount:1,rows:[{id:A}]};
      if(sql.includes("COUNT(*)::int"))return {rowCount:1,rows:[{n:0}]};
      if(sql.includes("UPDATE public.story_video_upload_intents"))return {rowCount:1,rows:[{media_id:REPORT}]};
      if(sql.includes("INSERT INTO public.media_assets"))return {rowCount:1,rows:[]};
      if(sql.includes("INSERT INTO public.story_video_uploads"))return {rowCount:1,rows:[]};
      throw Error("Unexpected SQL "+sql);
    },release(e){released.push(e);}
  };
  const pool={connect:async()=>videoClient,
    query:async(sql,args)=>{
      calls.push({sql,args});
      if(sql.includes("INSERT INTO public.story_video_upload_intents"))return {rowCount:1};
      if(sql.includes("UPDATE public.story_video_upload_intents"))return {rowCount:1,rows:[{media_id:REPORT}]};
      throw Error("Unexpected pool SQL "+sql);
    }};
  const accountModule={exports:{}};
  const script=fs.readFileSync(path.join(root,"backend/services/accountWriterTransaction.js"),"utf8");
  vm.runInNewContext(script,{
    module:accountModule,require:name=>{
      if(name==="./commentV2AccountScopedGate")return async()=>{};
      if(name==="./accountScopedCoordination")return {normalizeAndOrderAccounts:ids=>ids};
      if(name==="./accessTokenPolicy")return {isUuid:input=>/^[a-f0-9-]{36}$/.test(input)};
      if(name==="./readCapability")return {signedRead:async()=>{
        reads++;return revoked?{outcome:"invalid"}:{outcome:"ok",account:{
          auth_version:2,account_type:"normal",email_verified_at:"verified",status:"active"}};
      }};
      throw Error("Missing account helper "+name);
    }
  });
  const router={use(){},post(u,...handlers){routes[u]=handlers;}};
  const multer=()=>({single(){return ()=>{};}});
  multer.diskStorage=()=>({});
  multer.MulterError=class extends Error{};
  load("backend/routes/storyVideoUploads.js",{
    "express":{Router:()=>router},"multer":multer,"node:crypto":{randomUUID:()=>REPORT},
    "node:path":path,"node:fs/promises":{
      mkdir:async()=>{},stat:async()=>({size:500}),unlink:async()=>{}
    },"node:child_process":{execFile(){}},
    "node:util":{promisify:()=>async program=>program==="ffprobe"
      ?{stdout:JSON.stringify({streams:[{codec_type:"video",codec_name:"h264",width:720,height:1280}],
        format:{duration:"8.5"}})}:{stdout:""}},
    "../services/safeErrorLog":{logError(){}},
    "../db":pool,"../middleware/auth":()=>{},"../middleware/requireUnrestricted":()=>{},
    "../middleware/accountUploadLimiter":{limitAccountUpload:()=>()=>{}},
    "../services/r2FirstMedia":{uploadVerified:async()=>calls.push({sql:"R2-verified"}),
      cleanupUnreferenced:async()=>calls.push({sql:"DEFERRED-CLEANUP"})},
    "../services/r2AttestedStoryVideoRouteReview":{isEnabledFor:()=>false},
    "../services/r2VideoHttpWorkerPortReview":{requireSignedVideoWorker:()=>{throw Error("Not enabled");}},
    "../services/accountWriterTransaction":accountModule.exports,
    "../services/rightsReviewTransaction":rights
  });
  return {
    calls,released,reads:()=>reads,async run(){
      const res=response();
      await routes["/upload"].at(-1)({
        user:principal,file:{path:"/tmp/fake.mp4"},body:{},storyProcessorAcquired:true
      },res);
      return res;
    }
  };
}
test("Story video final metadata write locks and rechecks exact session",async()=>{
  const f=videoFixture(),res=await f.run();
  assert.equal(res.statusCode,201);assert.equal(f.reads(),2);
  assert(f.calls.some(x=>x.sql.includes("basubasa_lock_session_for_share")));
  assert(f.calls.some(x=>x.sql.includes("INSERT INTO public.media_assets")));
  assert.equal(f.calls.filter(x=>x.sql==="COMMIT").length,1);
  assert.equal(f.released.length,2);
});
test("Story video session revocation denies after upload without metadata commit",async()=>{
  const f=videoFixture({revoked:true}),res=await f.run();
  assert.equal(res.statusCode,401);
  assert(!f.calls.some(x=>x.sql.includes("INSERT INTO public.media_assets")));
  assert(f.calls.some(x=>x.sql.includes("needs_reconciliation")));
  assert(f.calls.some(x=>x.sql==="DEFERRED-CLEANUP"));
});
test("Story video uncertain metadata COMMIT discards client and returns no-retry",async()=>{
  const f=videoFixture({lostCommit:true}),res=await f.run();
  assert.equal(res.statusCode,409);assert.equal(res.body.code,"R2_UPLOAD_RECONCILIATION_REQUIRED");
  const commit=f.calls.findIndex(x=>x.sql==="COMMIT");
  assert(commit>=0);
  assert(!f.calls.slice(commit).some(x=>x.sql==="ROLLBACK"));
  assert(f.released.at(-1) instanceof Error);
});

test("real rights transaction failed BEGIN never reuses uncertain connection",async()=>{
  const c=mockClient({fail:"BEGIN"});
  await assert.rejects(rights({connect:async()=>c.client},async()=>({abort:false}),"abort"),/synthetic BEGIN/);
  assert.deepEqual(c.calls.map(x=>x.sql),["BEGIN"]);
  assert(c.released[0] instanceof Error);
});
test("real rights transaction failed ROLLBACK preserves original denial and discards",async()=>{
  const c=mockClient({fail:"ROLLBACK"});
  const original=Error("authorization failure");
  await assert.rejects(rights({connect:async()=>c.client},async()=>{throw original;},"abort"),x=>x===original);
  assert(c.released[0] instanceof Error);
  assert.equal(c.calls.filter(x=>x.sql==="ROLLBACK").length,1);
});
test("email request failed BEGIN produces no token writes and discards connection",async()=>{
  const f=emailFixture({fail:"BEGIN"}),res=response();
  await f.routes["/request"]({user:principal,body:{newEmail:"next@example.test",currentPassword:"pw"}},res);
  assert.equal(res.statusCode,500);
  assert(!f.c.calls.some(x=>x.sql.includes("INSERT INTO email_change_requests")));
  assert(f.c.released[0] instanceof Error);
});

// The installed moderator transaction guard, not a fake authorization stub,
// is exercised by the following actual-route synthetic tests.
const moderatorRequest=(action="claim")=>({user:principal,
  moderator:{accountId:A,role:"moderator"},params:{reportId:REPORT,action},body:{note:"Reviewed"},query:{}});
test("Story moderator claim locks account and session before report mutation",async()=>{
  const f=reportsFixture(),res=response();
  await f.routes["/:reportId/:action"](moderatorRequest(),res);
  assert.equal(res.statusCode,200);
  assert.equal(f.modAccountChecks(),2);
  assert.equal(f.modSessionChecks(),2);
  const actorLock=f.c.calls.findIndex(c=>c.sql.includes("basubasa_lock_account_for_share"));
  const reportLock=f.c.calls.findIndex(c=>c.sql.includes("SELECT * FROM public.basubasa_story_reports"));
  assert(actorLock>=0 && actorLock<reportLock);
  assert.equal(f.c.calls.at(-1).sql,"COMMIT");
});
test("Story moderator action rejects demotion before any report write",async()=>{
  const f=reportsFixture({moderatorDemoted:true}),res=response();
  await f.routes["/:reportId/:action"](moderatorRequest(),res);
  assert.equal(res.statusCode,503);
  assert(!f.c.calls.some(c=>c.sql.includes("UPDATE public.basubasa_story_reports")));
  assert.equal(f.c.calls.at(-1).sql,"ROLLBACK");
});
test("Story moderator action rejects revoked session before any report write",async()=>{
  const f=reportsFixture({moderatorRevoked:true}),res=response();
  await f.routes["/:reportId/:action"](moderatorRequest(),res);
  assert.equal(res.statusCode,503);
  assert(!f.c.calls.some(c=>c.sql.includes("UPDATE public.basubasa_story_reports")));
  assert.equal(f.c.calls.at(-1).sql,"ROLLBACK");
});
test("Story moderator action checks authorization again before COMMIT",async()=>{
  const f=reportsFixture({moderatorLateRevoked:true}),res=response();
  await f.routes["/:reportId/:action"](moderatorRequest(),res);
  assert.equal(res.statusCode,503);
  assert(f.c.calls.some(c=>c.sql.includes("INSERT INTO public.basubasa_story_report_events")));
  assert(!f.c.calls.some(c=>c.sql==="COMMIT"));
  assert.equal(f.c.calls.at(-1).sql,"ROLLBACK");
});
test("Story moderator report list has transaction-bound session gate",async()=>{
  const f=reportsFixture(),res=response();
  await f.routes["GET /"](moderatorRequest(),res);
  assert.equal(res.statusCode,200);assert.equal(f.modAccountChecks(),2);
  assert.equal(f.modSessionChecks(),2);
  assert.equal(f.c.calls.at(-1).sql,"COMMIT");
});
test("Story moderator report list returns no data for a revoked session",async()=>{
  const f=reportsFixture({moderatorRevoked:true}),res=response();
  await f.routes["GET /"](moderatorRequest(),res);
  assert.equal(res.statusCode,503);
  assert.equal(res.body.success,false);
  assert(!f.c.calls.some(c=>c.sql.includes("FROM public.basubasa_story_reports WHERE")));
  assert.equal(f.c.calls.at(-1).sql,"ROLLBACK");
});
test("Story moderator report list does not release data after late demotion",async()=>{
  const f=reportsFixture({moderatorLateDemoted:true}),res=response();
  await f.routes["GET /"](moderatorRequest(),res);
  assert.equal(res.statusCode,503);
  assert(!f.c.calls.some(c=>c.sql==="COMMIT"));
  assert.equal(f.c.calls.at(-1).sql,"ROLLBACK");
});
