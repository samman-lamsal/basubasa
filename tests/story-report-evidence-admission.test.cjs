"use strict";
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const Module=require('node:module');
const {admitStoryReportEvidence}=require('../backend/services/storyReportEvidenceAdmission');
const STORY='11111111-1111-4111-8111-111111111111';
const MEDIA='22222222-2222-4222-8222-222222222222';
const OWNER='33333333-3333-4333-8333-333333333333';
const REPORTER='44444444-4444-4444-8444-444444444444';
const SESSION='66666666-6666-4666-8666-666666666666';
// The route re-validates the reporter's bound session in-transaction (accountWriterTransaction.authorize ->
// signed account read). Synthetic key only; the capability query itself is answered by the fake client.
process.env.BASUBASA_READ_CAPABILITY_KEY_HEX=process.env.BASUBASA_READ_CAPABILITY_KEY_HEX||'ab'.repeat(32);
function mock(opts={}) {
 const calls=[];
 const client={calls,async query(sql,params){
  calls.push({sql,params});
  if(sql.includes('SELECT media_id FROM public.stories'))return {rowCount:opts.storyMissing?0:1,rows:opts.storyMissing?[]:[{media_id:opts.discoveryMedia||MEDIA}]};
  if(sql.includes('FROM public.media_assets'))return {rowCount:opts.mediaMissing?0:1,rows:opts.mediaMissing?[]:[{id:MEDIA,owner_account_id:OWNER,deleted_at:opts.mediaDeleted?new Date():null,status:opts.mediaStatus||'ready'}]};
  if(sql.includes('SELECT id, account_id, media_id FROM public.stories'))return {rowCount:opts.storyGone?0:1,rows:opts.storyGone?[]:[{id:STORY,account_id:opts.wrongOwner?REPORTER:OWNER,media_id:opts.changedMedia?STORY:MEDIA}]};
  if(sql.includes('FROM public.basubasa_media_cleanup_queue'))return {rowCount:opts.advanced?1:0,rows:opts.advanced?[{media_id:MEDIA}]:[]};
  throw Error('Unexpected SQL '+sql);
 }};
 return client;
}
test('Story admission requires client and valid UUID',async()=>{
 const c=mock();
 await assert.rejects(admitStoryReportEvidence(c,'oops'),TypeError);
 await assert.rejects(admitStoryReportEvidence(null,STORY),TypeError);
 assert.equal(c.calls.length,0);
});
test('Story admission locks media FOR UPDATE before Story FOR SHARE and queue',async()=>{
 const c=mock();
 assert.deepEqual(await admitStoryReportEvidence(c,STORY),{allowed:true,mediaId:MEDIA,ownerId:OWNER});
 assert.equal(c.calls.length,4);
 assert.match(c.calls[1].sql,/FOR UPDATE/);
 assert.match(c.calls[2].sql,/FOR SHARE/);
 assert.deepEqual(c.calls[1].params,[MEDIA]);
 assert.match(c.calls[3].sql,/tombstoned.*retry.*complete/s);
});
for(const [name,options,reason,length] of [
 ['missing Story',{storyMissing:true},'STORY_UNAVAILABLE',1],
 ['missing media',{mediaMissing:true},'MEDIA_UNAVAILABLE',2],
 ['soft deleted media',{mediaDeleted:true},'MEDIA_UNAVAILABLE',2],
 ['nonready media',{mediaStatus:'pending'},'MEDIA_UNAVAILABLE',2],
 ['deleted Story after discovery',{storyGone:true},'STORY_CHANGED',3],
 ['media swapped after discovery',{changedMedia:true},'STORY_CHANGED',3],
 ['foreign-owned media',{wrongOwner:true},'STORY_CHANGED',3],
 ['advanced cleanup',{advanced:true},'MEDIA_CLEANUP_ALREADY_ADVANCED',4]
]) test(`Story admission refuses ${name}`,async()=>{
 const c=mock(options);const r=await admitStoryReportEvidence(c,STORY);
 assert.equal(r.allowed,false);assert.equal(r.reason,reason);assert.equal(c.calls.length,length);
});
test('Story admission propagates lock error so transaction owner rolls back',async()=>{
 const e=new Error('lock timeout');
 await assert.rejects(admitStoryReportEvidence({query:async()=>{throw e;}},STORY),x=>x===e);
});
function loadRoute(fakeClient, options={}) {
 const file=path.resolve(__dirname,'../backend/routes/storyReports.js');
 const calls={};const routes={};
 const fakeRouter=()=>({use(){},post(p,f){routes[p]=f},get(p,f){routes['GET '+p]=f}});
 const pool={async connect(){return fakeClient}};
 const original=Module._load;
 Module._load=function(request,parent,isMain){
  if(parent?.filename===file){
   if(request==='express')return {Router:fakeRouter};
   if(request==='../db')return pool;
   if(request==='../middleware/auth'||request==='../middleware/requireModerator')return (_req,_res,next)=>next();
   if(request==='../services/storyAccess')return {
    UUID:/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    // The route re-evaluates visibility in-transaction and binds it to the locked media/owner.
    visibleStory:async()=>options.target===undefined?{account_id:OWNER,media_id:MEDIA}:options.target,
    visibleHighlightStory:async()=>options.target===undefined?{account_id:OWNER,media_id:MEDIA}:options.target
   };
  }
  return original.apply(this,arguments);
 };
 try{delete require.cache[file];require(file);}finally{Module._load=original;delete require.cache[file];}
 return routes['/'];
}
function reportClient(options={}) {
 const calls=[];
 const c={calls,releases:[],async query(sql,params){
  calls.push(sql);
  if(sql==='BEGIN'||sql.startsWith('SET LOCAL')||sql==='COMMIT'||sql==='ROLLBACK')return {rowCount:0,rows:[]};
  if(sql.includes('pg_advisory_xact_lock'))return {rows:[],rowCount:1};
  if(sql.includes('FROM public.accounts') && sql.includes('FOR NO KEY UPDATE')){assert.deepEqual(Array.from(params[0]),[REPORTER]);return {rows:[{id:REPORTER}],rowCount:1};}
  if(sql.includes('basubasa_lock_session_for_share'))return options.revoked?{rows:[],rowCount:0}:{rows:[{id:SESSION}],rowCount:1};
  if(sql.includes('basubasa_read_capability_v2'))return {rowCount:1,rows:[{result:{outcome:'ok',account:{auth_version:3,account_type:'normal',status:'active',email_verified_at:'2026-10-01T00:00:00Z'}}}]};
  if(sql.includes('count(*)::int'))return {rows:[{n:options.overLimit?25:0}],rowCount:1};
  if(sql.includes('SELECT media_id FROM public.stories'))return {rows:[{media_id:MEDIA}],rowCount:1};
  if(sql.includes('FROM public.media_assets'))return {rows:[{id:MEDIA,owner_account_id:OWNER,deleted_at:null,status:'ready'}],rowCount:1};
  if(sql.includes('SELECT id, account_id, media_id FROM public.stories'))return {rows:[{id:STORY,account_id:OWNER,media_id:MEDIA}],rowCount:1};
  if(sql.includes('FROM public.basubasa_media_cleanup_queue'))return {rows:options.advanced?[{media_id:MEDIA}]:[],rowCount:options.advanced?1:0};
  if(sql.includes('INSERT INTO public.basubasa_story_reports')){
   if(options.insertError)throw Object.assign(new Error('duplicate'),{code:options.insertError});
   return {rows:[{id:'55555555-5555-4555-8555-555555555555',story_id_snapshot:STORY,highlight_id:null,status:'pending',created_at:'2026-10-17'}],rowCount:1};
  }
  throw Error('Unexpected SQL '+sql);
 },release(err){this.releases.push(err)}};
 return c;
}
async function invoke(client,opts={}) {
 const handler=loadRoute(client);
 const req={user:{id:REPORTER,sessionId:SESSION,authVersion:3,accountType:'normal'},body:{storyId:STORY,reason:'spam'}};
 const res={statusCode:200,set(){return this},status(v){this.statusCode=v;return this},json(v){this.body=v;return this}};
 await handler(req,res);
 return res;
}
test('real Story report route commits only after media lock and evidence-hold insert',async()=>{
 const c=reportClient();const r=await invoke(c);
 assert.equal(r.statusCode,201);assert.equal(r.body.success,true);
 assert.ok(c.calls.indexOf('COMMIT')>c.calls.findIndex(x=>x.includes('INSERT INTO public.basubasa_story_reports')));
 assert.ok(c.calls.findIndex(x=>x.includes('FOR UPDATE'))<c.calls.findIndex(x=>x.includes('INSERT INTO public.basubasa_story_reports')));
 assert.equal(c.releases.length,1);assert.equal(c.releases[0],null);
});
test('route rolls back over-limit reporter before media checks',async()=>{
 const c=reportClient({overLimit:true});const r=await invoke(c);
 assert.equal(r.statusCode,429);assert.equal(c.calls.at(-1),'ROLLBACK');
 assert.equal(c.calls.some(x=>x.includes('SELECT media_id FROM public.stories')),false);
});
test('route rolls back advanced cleanup with no report insertion',async()=>{
 const c=reportClient({advanced:true});const r=await invoke(c);
 assert.equal(r.statusCode,409);assert.equal(c.calls.at(-1),'ROLLBACK');
 assert.equal(c.calls.some(x=>x.includes('INSERT INTO public.basubasa_story_reports')),false);
});
test('in-transaction visibility bound to a different media item refuses: 404, rollback, no report',async()=>{
 const c=reportClient();const handler=loadRoute(c,{target:{account_id:OWNER,media_id:'77777777-7777-4777-8777-777777777777'}});
 const res={statusCode:200,set(){return this},status(v){this.statusCode=v;return this},json(v){this.body=v;return this}};
 await handler({user:{id:REPORTER,sessionId:SESSION,authVersion:3,accountType:'normal'},body:{storyId:STORY,reason:'spam'}},res);
 assert.equal(res.statusCode,404);assert.equal(c.calls.at(-1),'ROLLBACK');
 assert.equal(c.calls.some(x=>x.includes('INSERT INTO public.basubasa_story_reports')),false);
});
test('revoked reporter session is refused in-transaction: 401, rollback, no report',async()=>{
 const c=reportClient({revoked:true});const r=await invoke(c);
 assert.equal(r.statusCode,401);assert.equal(c.calls.at(-1),'ROLLBACK');
 assert.equal(c.calls.some(x=>x.includes('INSERT INTO public.basubasa_story_reports')),false);
});
test('route rolls back and preserves duplicate response',async()=>{
 const c=reportClient({insertError:'23505'});const r=await invoke(c);
 assert.equal(r.statusCode,409);assert.equal(c.calls.at(-1),'ROLLBACK');
});
test('source preserves trigger and route feature flags',()=>{
 const src=fs.readFileSync(path.resolve(__dirname,'../backend/routes/storyReports.js'),'utf8');
 const migration=fs.readFileSync(path.resolve(__dirname,'../backend/migrations/20261013_fasttrack_story_reports.sql'),'utf8');
 assert.match(src,/BASUBASA_STORIES_ENABLED/);assert.match(src,/BASUBASA_STORY_REPORTS_ENABLED/);
 assert.match(migration,/basubasa_story_report_hold_insert/);
 assert.match(src,/const admission=await admitStoryReportEvidence/);
});
