'use strict';
// Real handlers/transaction helper with synthetic database receipts. No JWT/PG claim.
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const tx=require('../backend/services/rightsReviewTransaction');
const policy=require('../backend/services/reelAudioRightsPolicy');
const {createRequire}=require('node:module');
const txRequire=createRequire(require.resolve('../backend/services/accountWriterTransaction'));
const guard=require('../backend/services/moderationActorTransactionGuard');
const id=n=>`10000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const flows=[{name:'open',router:1,route:'/reels/:reelId/open',writes:2},
 {name:'appeal',router:0,route:'/:caseId/appeal',writes:3},
 {name:'dismiss',router:1,route:'/cases/:caseId/decision',writes:2},
 {name:'request_mute',router:1,route:'/cases/:caseId/decision',writes:2}];
function harness(flow,o={}){
 const queries=[],releases=[],routers=[];let writes=0,checks=0,sessionChecks=0;
 const actor=flow.router===1?id(1):id(2);
 const user={id:actor,sessionId:id(10),authVersion:2,accountType:'normal'};
 const authModule={exports:{}};
 vm.runInNewContext(fs.readFileSync(txRequire.resolve('./accountWriterTransaction'),'utf8'),{module:authModule,require:name=>name==='./readCapability'?{signedRead:async()=>{checks++;return o.finalExpiry&&checks===2?{outcome:'invalid'}:{outcome:'ok',account:{account_type:'normal',status:'active',auth_version:2,email_verified_at:'synthetic'}};}}:txRequire(name)});
 const status=o.status??(flow.name==='appeal'?'mute_queued':'pending');
 const source=o.source===undefined?id(5):o.source;
 const muted=o.muted===undefined?id(6):o.muted;
 const video=o.video===undefined?(status==='muted'?muted:source):o.video;
 const owner=o.owner??id(2);
 const client={async query(sql,args){
  queries.push({sql,args});
  if(sql==='COMMIT'&&o.failCommit)throw Error('synthetic commit uncertainty');
  if(sql==='ROLLBACK'&&o.failRollback)throw Error('synthetic rollback failure');
  if(sql.includes('FOR NO KEY UPDATE'))return {rowCount:1,rows:[{id:actor}]};
  if(sql.includes('basubasa_lock_account_for_share'))return {rowCount:1,rows:[{id:actor,role:o.demoted?'user':'moderator',status:'active',auth_version:2}]};
  if(sql.includes('basubasa_lock_session_for_share')){sessionChecks++;const expired=o.revoked||(o.finalExpiry&&sessionChecks===2);
    return {rowCount:expired?0:1,rows:expired?[]:[{id:id(10)}]};}
  if(/^(INSERT|UPDATE) /.test(sql)){
   writes++;if(writes===o.badWrite)return {rowCount:o.badCount,rows:[]};
   return {rowCount:1,rows:[{id:id(7),status:'pending'}]};
  }
  if(sql.startsWith('SELECT 1 FROM public.basubasa_reel_audio_cases'))return {rowCount:0,rows:[]};
  if(sql.includes('FROM public.basubasa_reel_audio_cases'))return {rowCount:1,rows:[{id:id(3),status,owner_account_id:id(2),reel_id:id(4),source_video_media_id:source,muted_video_media_id:muted}]};
  if(sql.includes('FROM public.reels'))return {rowCount:1,rows:[{id:id(4),account_id:owner,deleted_at:o.deleted??null,video_media_id:video,storage_provider:'r2',media_deleted_at:null,media_status:'ready'}]};
  if(sql==='BEGIN'||sql==='COMMIT'||sql==='ROLLBACK'||sql.startsWith('SET LOCAL'))return {};
  throw Error('Unexpected fixture SQL');
 },release(error){releases.push(error);}};
 const deps={express:{Router(){const routes={};routers.push(routes);return {use(){},get(){},post(name,...h){routes[name]=h.at(-1);}};}},
 '../db':{connect:async()=>client},'../services/rightsReviewTransaction':tx,
 '../services/accountWriterTransaction':authModule.exports,'../services/moderationActorTransactionGuard':guard,
 '../services/reelAudioRightsPolicy':policy,'../services/rightsEvidenceAdmission':{admitRightsEvidenceMedia:async()=>({allowed:true})},
 '../services/safeErrorLog':{logError(){}},'../middleware/auth':()=>{},'../middleware/requireModerator':()=>{}};
 const module={exports:{}};
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../backend/routes/reelAudioRights.js'),'utf8'),{module,exports:module.exports,require(name){assert(Object.hasOwn(deps,name),name);return deps[name];},process:{env:{BASUBASA_REEL_AUDIO_RIGHTS_ENABLED:'1'}}});
 const req={params:{caseId:id(3),reelId:id(4)},user,moderator:{accountId:actor,role:'moderator'},body:{action:flow.name,note:'Synthetic detailed rights review decision note'}};
 if(flow.name==='open')req.body={basis:'copyright_notice',reason:'Synthetic reviewed rights claim with sufficient detail',evidenceRef:'private-case:fixture'};
 if(flow.name==='appeal')req.body={statement:'Synthetic detailed explanation of the appeal against this rights case',signature:'Synthetic Owner',goodFaith:true};
 const res={statusCode:200,status(n){this.statusCode=n;return this;},json(v){this.body=v;return this;}};
 return {queries,releases,res,get writes(){return writes;},run:()=>routers[flow.router][flow.route](req,res)};
}
for(const flow of flows){
 test(`${flow.name}: state and audit writes commit before success`,async()=>{
  const h=harness(flow);await h.run();assert.equal(h.res.body.success,true);assert.equal(h.writes,flow.writes);assert.equal(h.queries.at(-1).sql,'COMMIT');assert.deepEqual(h.releases,[null]);
 });
 test(`${flow.name}: each malformed/suppressed write rolls back`,async()=>{
  for(let badWrite=1;badWrite<=flow.writes;badWrite++)for(const badCount of [0,2,undefined,'1']){
   const h=harness(flow,{badWrite,badCount});await h.run();assert.equal(h.res.statusCode,503);assert.equal(h.res.body.success,false);
   assert.equal(h.writes,badWrite);assert.equal(h.queries.at(-1).sql,'ROLLBACK');assert(!h.queries.some(q=>q.sql==='COMMIT'));assert.deepEqual(h.releases,[null]);
  }
 });
}
test('appeals accept the current source before muting and exact muted rendition after publication',async()=>{
 for(const status of ['mute_queued','rendered','muted']){const h=harness(flows[1],{status});await h.run();assert.equal(h.res.statusCode,201);assert.equal(h.writes,3);}
});
test('stale/replaced and malformed appeal bindings deny without any writes',async()=>{
 for(const status of ['mute_queued','rendered','muted']){
  const variants=[{video:id(9)},{source:null},{owner:id(9)},{deleted:'2026-10-23'}];
  if(status==='muted')variants.push({muted:null},{muted:id(5)});
  for(const change of variants){const h=harness(flows[1],{status,...change});await h.run();assert.equal(h.res.statusCode,409);assert.equal(h.writes,0);assert.equal(h.queries.at(-1).sql,'ROLLBACK');}
 }
});
test('failed audit and rollback discard the connection',async()=>{
 const h=harness(flows[1],{badWrite:3,badCount:0,failRollback:true});await h.run();assert.equal(h.res.statusCode,503);assert(h.releases[0] instanceof Error);assert.equal(h.queries.filter(q=>q.sql==='ROLLBACK').length,1);
});
test('uncertain commit never retries or reports a successful rights mutation',async()=>{
 const h=harness(flows[3],{failCommit:true});await h.run();assert.equal(h.res.statusCode,503);assert.equal(h.writes,2);assert(h.releases[0] instanceof Error);assert.equal(h.queries.at(-1).sql,'COMMIT');assert(!h.queries.some(q=>q.sql==='ROLLBACK'));
});

test('audio rights mutations reject revoked sessions and role loss before writing',async()=>{
 for(const flow of flows){const h=harness(flow,{revoked:true});await h.run();assert.equal(h.res.statusCode,503);assert.equal(h.writes,0);assert.equal(h.queries.at(-1).sql,'ROLLBACK');}
 const h=harness(flows[3],{demoted:true});await h.run();assert.equal(h.writes,0);assert.equal(h.res.statusCode,503);
});

test('audio rights expiry at commit cannot authorize muting or appeal publication',async()=>{
 for(const flow of flows){const h=harness(flow,{finalExpiry:true});await h.run();assert.equal(h.res.statusCode,503);
  assert.equal(h.writes,flow.writes);assert.equal(h.queries.at(-1).sql,'ROLLBACK');assert(!h.queries.some(q=>q.sql==='COMMIT'));
  assert(!h.queries.some(q=>/DELETE FROM|UPDATE public.reels|UPDATE public.media_assets/.test(q.sql)));
 }
});
