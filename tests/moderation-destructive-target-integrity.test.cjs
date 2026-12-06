'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const actor='00000001-0000-4000-8000-000000000001';
const targetOwner='00000002-0000-4000-8000-000000000001';
const reportId='00000003-0000-4000-8000-000000000001';
const contentId='00000004-0000-4000-8000-000000000001';
const types={post_id:'posts',comment_id:'comments',reel_id:'reels',reel_comment_id:'reel_comments'};
function make({refs={post_id:contentId},mode='success'}={}){
 const calls=[],released=[],routes={};
 const report={id:reportId,post_id:null,comment_id:null,reel_id:null,reel_comment_id:null,status:'reviewing',reviewed_by_account_id:actor,...refs};
 const client={async query(sql){
  calls.push(sql);
  if(sql==='BEGIN'||sql==='ROLLBACK'||sql==='COMMIT')return {};
  if(/FROM reports\s+WHERE id = \$1\s+FOR UPDATE/.test(sql))return {rowCount:1,rows:[report]};
  if(/FROM (posts|comments|reels|reel_comments)\s+WHERE id = \$1\s+FOR UPDATE/.test(sql))return {rowCount:1,rows:[{id:contentId,account_id:targetOwner,deleted_at:null}]};
  if(/UPDATE (posts|comments|reels|reel_comments)\s+SET deleted_at/.test(sql))return {rowCount:mode==='stale_update'?0:1,rows:[]};
  if(/UPDATE reports\s+SET status = 'resolved'/.test(sql))return {rowCount:mode==='stale_resolution'?0:1,rows:mode==='stale_resolution'?[]:[{id:reportId,status:'resolved'}]};
  if(/INSERT INTO moderation_actions/.test(sql))return {rowCount:mode==='missing_audit'?0:1,rows:[]};
  // DSA Art 17 transparency record (current route contract, after audit, before COMMIT).
  if(/INSERT INTO public\.basubasa_moderation_transparency/.test(sql))return {rowCount:1,rows:[]};
  if(/DELETE FROM notifications/.test(sql))return {rowCount:1,rows:[]};
  throw new Error('Unexpected SQL '+sql.slice(0,100));
 },release(e){released.push(e)}};
 const deps={
  '../services/safeErrorLog':{logError(){}},
  express:{Router:()=>({post(name,...chain){routes[name]=chain.at(-1)},get(){}})},
  '../db':{connect:async()=>client},
  '../services/reportWriterCoordination':{reportWriterCoordination:async()=>{}},
  '../services/moderationActorTransactionGuard':{assertModerationActorInTransaction:async()=>{},sendModerationAuthFailure:()=>false},
  '../services/commentV2AccountScopedGate':async()=>{},
  '../middleware/auth':()=>{},'../middleware/requireModerator':()=>{},'../middleware/requireAdmin':()=>{}
 };
 const mod={exports:{}};
 vm.runInNewContext(fs.readFileSync(path.resolve(__dirname,'../backend/routes/moderation.js'),'utf8'),{module:mod,exports:mod.exports,require:n=>{assert(n in deps,`Unexpected dependency ${n}`);return deps[n]},console:{error(){}},Buffer});
 const req={params:{reportId},body:{note:'Reviewed harmful content'},user:{id:actor,sessionId:actor,authVersion:1},moderator:{accountId:actor,role:'moderator'}};
 const res={code:200,body:null,status(code){this.code=code;return this},json(data){this.body=data;return this}};
 return {client,calls,released,req,res,invoke:()=>routes['/reports/:reportId/remove-content'](req,res)};
}
for(const refs of [{},{post_id:contentId,reel_id:contentId},{comment_id:contentId,reel_comment_id:contentId}]){
 test('malformed report reference set refused before target mutation: '+Object.keys(refs).join(','),async()=>{
  const x=make({refs});await x.invoke();
  assert.equal(x.res.code,409);assert.equal(x.res.body.success,false);
  assert(x.calls.includes('ROLLBACK'));assert(!x.calls.includes('COMMIT'));
  assert(!x.calls.some(s=>/UPDATE |INSERT INTO|DELETE FROM notifications/.test(s)));
  assert.deepEqual(x.released,[undefined]);
 });
}
for(const [field,table] of Object.entries(types)){
 test('no successful removal reported for zero-row '+table+' soft-delete',async()=>{
  const x=make({refs:{[field]:contentId},mode:'stale_update'});await x.invoke();
  assert.equal(x.res.code,500);assert.equal(x.res.body.success,false);
  assert(x.calls.some(s=>s.includes('UPDATE '+table)));
  assert(!x.calls.some(s=>/DELETE FROM notifications|UPDATE reports\s+SET status|INSERT INTO moderation_actions/.test(s)));
  assert(x.calls.includes('ROLLBACK'));assert(!x.calls.includes('COMMIT'));
 });
 test('successful '+table+' removal resolves report and writes audit atomically',async()=>{
  const x=make({refs:{[field]:contentId}});await x.invoke();
  assert.equal(x.res.code,200);assert.equal(x.res.body.success,true);
  assert.equal(x.calls.at(-1),'COMMIT');
  const updateIx=x.calls.findIndex(s=>s.includes('UPDATE '+table));
  const noticeIx=x.calls.findIndex(s=>s.includes('DELETE FROM notifications'));
  const resolveIx=x.calls.findIndex(s=>s.includes("UPDATE reports\n                     SET status = 'resolved'"));
  const auditIx=x.calls.findIndex(s=>s.includes('INSERT INTO moderation_actions'));
  assert(updateIx<noticeIx&&noticeIx<resolveIx&&resolveIx<auditIx);
  const transparencyIx=x.calls.findIndex(s=>s.includes('INSERT INTO public.basubasa_moderation_transparency'));
  assert(auditIx<transparencyIx&&transparencyIx<x.calls.length-1);
  assert.deepEqual(x.released,[undefined]);
 });
}
for(const mode of ['stale_resolution','missing_audit'])test(mode+' forces full rollback before client release',async()=>{
 const x=make({mode});await x.invoke();
 assert.equal(x.res.code,500);assert.equal(x.res.body.success,false);
 assert(x.calls.includes('ROLLBACK'));assert(!x.calls.includes('COMMIT'));
 assert.deepEqual(x.released,[undefined]);
});
