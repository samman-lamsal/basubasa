'use strict';
// Actual handlers and transaction helper, synthetic query receipts only.
// This does not test JWT middleware or execute PostgreSQL.
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const tx=require('../backend/services/rightsReviewTransaction');
const validation=require('../backend/services/copyrightValidation');
const {createRequire}=require('node:module');
const txRequire=createRequire(require.resolve('../backend/services/accountWriterTransaction'));
const guard=require('../backend/services/moderationActorTransactionGuard');
const {recordCopyrightStrikeInTransaction}=require('../backend/services/adSafetyService');
const id=n=>`10000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const flows=[
 {name:'notice',router:0,route:'/notices',writes:2},
 {name:'appeal',router:0,route:'/notices/:caseId/appeal',writes:2},
 {name:'claim',router:1,route:'/notices/:caseId/:action',writes:2},
 {name:'dismiss',router:1,route:'/notices/:caseId/:action',writes:2},
 {name:'remove',router:1,route:'/notices/:caseId/:action',writes:5},
 {name:'reject',router:1,route:'/appeals/:appealId/:action',writes:2},
 {name:'escalate',router:1,route:'/appeals/:appealId/:action',writes:2}
];
function harness(flow,options={}){
 const routers=[],queries=[],releases=[];let writes=0,checks=0,sessionChecks=0;
 const actor=flow.router===1?id(4):flow.name==='appeal'?id(3):id(1);
 const user={id:actor,sessionId:id(9),authVersion:2,accountType:'normal'};
 const authModule={exports:{}};
 vm.runInNewContext(fs.readFileSync(txRequire.resolve('./accountWriterTransaction'),'utf8'),{module:authModule,require:name=>name==='./readCapability'?{signedRead:async()=>{checks++;return options.finalExpiry&&checks===2?{outcome:'invalid'}:{outcome:'ok',account:{account_type:'normal',status:'active',auth_version:2,email_verified_at:'synthetic'}};}}:txRequire(name)});
 const client={async query(sql,args){
  queries.push({sql,args});
  if(sql==='COMMIT'&&options.failCommit)throw Error('synthetic transport loss');
  if(sql==='ROLLBACK'&&options.failRollback)throw Error('synthetic rollback loss');
  if(sql.includes('FOR NO KEY UPDATE'))return {rowCount:1,rows:[{id:actor}]};
  if(sql.includes('basubasa_lock_account_for_share'))return {rowCount:1,rows:[{id:actor,role:options.demoted?'user':'moderator',status:'active',auth_version:2}]};
  if(sql.includes('basubasa_lock_session_for_share')){sessionChecks++;const expired=options.revoked||(options.finalExpiry&&sessionChecks===2);
    return {rowCount:expired?0:1,rows:expired?[]:[{id:id(9)}]};}
  if(sql==='SELECT id FROM public.accounts WHERE id=$1 FOR UPDATE')return {rowCount:1,rows:[{id:id(3)}]};
  if(sql.includes('COUNT(*)::int AS n FROM public.basubasa_copyright_strikes'))return {rowCount:1,rows:[{n:1}]};
  if(/^(INSERT|UPDATE) /.test(sql)){
   writes++;
   if(writes===options.badWrite)return {rowCount:options.badCount,rows:[]};
   return {rowCount:1,rows:[{id:id(8),status:'pending',created_at:'2026-10-22'}]};
  }
  if(sql.startsWith('SELECT email'))return {rowCount:1,rows:[{email:'synthetic@example.invalid'}]};
  if(sql.includes('FROM public.posts'))return {rowCount:1,rows:[{id:id(5),account_id:id(3),deleted_at:null,expires_at:null,media_id:null}]};
  if(sql.includes('FROM public.basubasa_copyright_appeals a'))return {rowCount:1,rows:[{id:id(8),case_id:id(7),status:'pending',owner_account_id:id(3),claimant_account_id:id(2),reviewed_by_account_id:id(6)}]};
  if(sql.includes('FROM public.basubasa_copyright_cases'))return {rowCount:1,rows:[{id:id(7),status:flow.name==='claim'?'pending':flow.name==='appeal'?'removed':'reviewing',owner_account_id:id(3),claimant_account_id:id(2),reviewed_by_account_id:id(4),target_type:'post',target_id:id(5),media_id:null,secondary_media_id:null}]};
  if(sql.startsWith('DELETE FROM public.notifications'))return {rowCount:0,rows:[]};
  if(sql==='BEGIN'||sql==='ROLLBACK'||sql==='COMMIT'||sql.startsWith('SET LOCAL'))return {};
  throw Error('Unexpected fixture query');
 },release(error){releases.push(error);}};
 const deps={express:{Router(){const routes={};routers.push(routes);return {use(){},get(){},post(name,...handlers){routes[name]=handlers.at(-1);}};}},
  '../db':{connect:async()=>client},'../services/rightsReviewTransaction':tx,
  '../services/accountWriterTransaction':authModule.exports,
  '../services/moderationActorTransactionGuard':guard,
  '../services/copyrightValidation':validation,
  '../services/copyrightNoticeAdmission':{checkCopyrightNoticeAdmission:async()=>({allowed:true})},
  '../services/rightsEvidenceAdmission':{admitRightsEvidenceMedia:async()=>({allowed:true})},
  '../services/safeErrorLog':{logError(){}},
  '../services/adSafetyService':{recordCopyrightStrikeInTransaction},
  '../middleware/auth':()=>{},'../middleware/requireModerator':()=>{},'../middleware/requireAdmin':()=>{}};
 const module={exports:{}};
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../backend/routes/copyright.js'),'utf8'),{module,exports:module.exports,require(name){assert(Object.hasOwn(deps,name),name);return deps[name];},process:{env:{BASUBASA_COPYRIGHT_ENABLED:'1'}},Date});
 const req={params:{caseId:id(7),appealId:id(8),action:flow.name},user,moderator:{accountId:actor,role:'moderator'},body:{note:'Documented synthetic review decision'}};
 if(flow.name==='notice')req.body={targetType:'post',targetId:id(5),legalName:'Synthetic Person',workDescription:'Synthetic original copyrighted work description',rightsExplanation:'Synthetic explanation of the rights claimed for this work',signature:'Synthetic Person',goodFaith:true,accuracy:true};
 if(flow.name==='appeal')req.body={statement:'Synthetic appeal statement for a removed piece of content',signature:'Synthetic Owner',goodFaith:true};
 if(flow.name==='claim')req.body={};
 const res={statusCode:200,status(code){this.statusCode=code;return this;},json(value){this.body=value;return this;}};
 return {queries,releases,res,get writes(){return writes;},run:()=>routers[flow.router][flow.route](req,res)};
}
for(const flow of flows){
 test(`${flow.name}: expected state and audit writes commit before success`,async()=>{
  const h=harness(flow);await h.run();assert.equal(h.res.body.success,true);assert.equal(h.writes,flow.writes);
  assert.equal(h.queries.at(-1).sql,'COMMIT');assert.deepEqual(h.releases,[null]);
 });
 test(`${flow.name}: every suppressed or malformed write rolls back`,async()=>{
  for(let badWrite=1;badWrite<=flow.writes;badWrite++)for(const badCount of [0,2,undefined,'1']){
   const h=harness(flow,{badWrite,badCount});await h.run();
   assert.equal(h.res.statusCode,503);assert.equal(h.res.body.success,false);
   assert.equal(h.writes,badWrite,'no later mutation after invalid receipt');
   assert.equal(h.queries.at(-1).sql,'ROLLBACK');assert(!h.queries.some(q=>q.sql==='COMMIT'));
   assert.deepEqual(h.releases,[null]);assert(!JSON.stringify(h.res.body).includes('COPYRIGHT_WRITE'));
  }
 });
}
test('failed audit plus rollback failure discards connection',async()=>{
 const h=harness(flows[4],{badWrite:3,badCount:0,failRollback:true});await h.run();
 assert.equal(h.res.statusCode,503);assert(h.releases[0] instanceof Error);
 assert.equal(h.queries.filter(q=>q.sql==='ROLLBACK').length,1);
});
test('uncertain commit never reports success or retries the legal action',async()=>{
 const h=harness(flows[4],{failCommit:true});await h.run();assert.equal(h.res.statusCode,503);
 assert.equal(h.writes,5);assert(h.releases[0] instanceof Error);
 assert.equal(h.queries.at(-1).sql,'COMMIT');assert(!h.queries.some(q=>q.sql==='ROLLBACK'));
});

test('copyright mutations reject revoked sessions and moderator demotion before any legal write',async()=>{
 for(const flow of flows){const h=harness(flow,{revoked:true});await h.run();assert.equal(h.res.statusCode,503);
  assert.equal(h.writes,0);assert.equal(h.queries.at(-1).sql,'ROLLBACK');}
 const h=harness(flows[4],{demoted:true});await h.run();assert.equal(h.writes,0);assert.equal(h.res.statusCode,503);
});

test('copyright final expiry rolls back case, strike, monetization and audit as one transaction',async()=>{
 for(const flow of [flows[0],flows[4]]){const h=harness(flow,{finalExpiry:true});await h.run();
  assert.equal(h.writes,flow.writes);assert.equal(h.res.statusCode,503);
  assert.equal(h.queries.at(-1).sql,'ROLLBACK');assert(!h.queries.some(q=>q.sql==='COMMIT'));
  assert.equal(h.queries.filter(q=>q.sql==='BEGIN').length,1);assert.equal(h.releases.length,1);
 }
});
