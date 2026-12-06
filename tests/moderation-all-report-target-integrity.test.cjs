'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const moderator='00000001-0000-4000-8000-000000000001';
const reportId='00000002-0000-4000-8000-000000000001';
const contentId='00000003-0000-4000-8000-000000000001';
const names=['claim','dismiss','resolve','suspend-account','ban-account','restrict-account'];
const malformed=[
 {label:'no-target',fields:{}},
 {label:'two-targets',fields:{post_id:contentId,comment_id:contentId}},
 {label:'three-targets',fields:{post_id:contentId,reel_id:contentId,reel_comment_id:contentId}}
];
function create(route,fields){
 const calls=[],released=[],routes={};
 const report={id:reportId,post_id:null,comment_id:null,reel_id:null,reel_comment_id:null,status:route==='claim'?'pending':'reviewing',reviewed_by_account_id:moderator,...fields};
 const client={async query(sql){
  calls.push(sql);
  if(['BEGIN','COMMIT','ROLLBACK'].includes(sql))return {rowCount:0,rows:[]};
  if(route==='claim'&&/UPDATE reports\s+SET status = 'reviewing'/.test(sql)){
   assert.match(sql,/\(post_id IS NOT NULL\)::int/);
   assert.match(sql,/\(comment_id IS NOT NULL\)::int/);
   assert.match(sql,/\(reel_id IS NOT NULL\)::int/);
   assert.match(sql,/\(reel_comment_id IS NOT NULL\)::int/);
   assert.match(sql,/\) = 1/);
   return {rowCount:0,rows:[]};
  }
  if(route==='claim'&&/SELECT status,post_id,comment_id,reel_id,reel_comment_id\s+FROM reports/.test(sql))return {rowCount:1,rows:[report]};
  if(/FROM reports\s+WHERE id = \$1\s+FOR UPDATE/.test(sql))return {rowCount:1,rows:[report]};
  throw new Error('Unexpected query after malformed report: '+sql.slice(0,100));
 },release(e){released.push(e)}};
 const deps={
  '../services/safeErrorLog':{logError(){}},
  express:{Router:()=>({post(name,...callbacks){routes[name]=callbacks.at(-1)},get(){}})},
  '../db':{connect:async()=>client},
  '../services/reportWriterCoordination':{reportWriterCoordination:async()=>{}},
  '../services/moderationActorTransactionGuard':{assertModerationActorInTransaction:async()=>{},sendModerationAuthFailure:()=>false},
  '../services/commentV2AccountScopedGate':async()=>{},
  '../middleware/auth':()=>{},'../middleware/requireModerator':()=>{},'../middleware/requireAdmin':()=>{}
 };
 const m={exports:{}};
 vm.runInNewContext(fs.readFileSync(path.resolve(__dirname,'../backend/routes/moderation.js'),'utf8'),{module:m,exports:m.exports,require:n=>{assert(n in deps,`Unknown dependency: ${n}`);return deps[n]},Buffer,console:{error(){}}});
 const req={params:{reportId},body:{note:'Reviewed content with audit',durationHours:12},user:{id:moderator,authVersion:1,sessionId:moderator},moderator:{accountId:moderator,role:'admin'},admin:{accountId:moderator,role:'admin'}};
 const res={code:200,body:null,status(n){this.code=n;return this},json(body){this.body=body;return this}};
 return {calls,released,res,invoke:()=>routes[`/reports/:reportId/${route}`](req,res)};
}
for(const route of names){
 for(const bad of malformed){
  test(`report ${route} refuses corrupted ${bad.label} before audit/state change`,async()=>{
   const x=create(route,bad.fields);
   await x.invoke();
   assert.equal(x.res.code,409);
   assert.equal(x.res.body?.error,'Report has an invalid content target');
   assert(x.calls.includes('ROLLBACK'));
   assert(!x.calls.includes('COMMIT'));
   assert(!x.calls.some(s=>/INSERT INTO moderation_actions|UPDATE accounts|DELETE FROM sessions/.test(s)));
   assert.deepEqual(x.released,[undefined]);
  });
 }
}
