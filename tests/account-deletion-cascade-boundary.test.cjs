'use strict';
// Offline transaction recorder. No pg, R2, filesystem deletion, or network.
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const backend=path.resolve(__dirname,'../backend');
const ID='00000001-0000-4000-8000-000000000001';
function load(file,deps,processMock={argv:[],env:{}}){
 const m={exports:{}};
 vm.runInNewContext(fs.readFileSync(path.join(backend,file),'utf8'),{
  module:m,require:name=>{if(!(name in deps))throw new Error('unexpected require '+name);return deps[name]},
  console:{log(){},error(){}},process:processMock,Buffer
 },{filename:file});
 return m.exports;
}
function deletion({reported=false,crossAccount=false,badRollback=false,readFailure=false,noCascadeResult=false,deleteReady=false,commitFailure=false,parentRows=0,malformedParentLock=false,parentLockFailure=false,rightsRetention=null,unverifiedRightsRetention=false,unverifiedChild=false}={}) {
 const calls=[],released=[];
 const client={async query(sql){calls.push(sql);
  if(sql.includes('AS installed'))return {rowCount:1,rows:[{installed:false}]}; /* round 6: HIDE migration absent here */
  if(sql==='ROLLBACK'&&badRollback)throw Error('rollback-unsafe');
  if(sql==='COMMIT'&&commitFailure)throw Error('commit-unknown');
  if(sql==='BEGIN'||sql==='ROLLBACK'||sql.startsWith('SET LOCAL'))return {rowCount:0,rows:[]};
  if(sql.includes('SELECT id FROM accounts WHERE id=$1'))return {rowCount:1,rows:[{id:ID}]};
  if(sql.includes('FROM media_assets WHERE owner_account_id=$1'))return {rows:[],rowCount:0};
  if(/^SELECT id FROM public\.(posts|reels|comments|reel_comments|stories|story_highlights|anonymous_aliases) WHERE account_id=\$1 /.test(sql)) {
   if(parentLockFailure)throw Error('parent-lock-unavailable');
   if(malformedParentLock)return {rowCount:0};
   return {rows:Array.from({length:parentRows},(_,i)=>({id:String(i)})),rowCount:parentRows};
  }
  if(sql.includes('FROM moderation_actions')){if(readFailure)throw Error('read-unavailable');return {rows:[{blocked:false}],rowCount:1};}
  if(sql.includes('FROM reports x'))return {rows:[{blocked:reported}],rowCount:1};
  const legalTable=sql.includes('FROM public.basubasa_copyright_cases')?'copyright':
    sql.includes('FROM public.basubasa_reel_audio_cases')?'audio_case':
    sql.includes('FROM public.basubasa_reel_audio_appeals')?'audio_appeal':
    sql.includes('FROM public.basubasa_reel_music_uses')?'music_use':
    sql.includes('FROM public.basubasa_child_safety_reports')?'child_safety':null;
  if(legalTable){
   if(unverifiedRightsRetention || (unverifiedChild && legalTable==='child_safety'))return {rows:[],rowCount:0};
   return {rows:[{blocked:rightsRetention===legalTable}],rowCount:1};
  }
  if(sql.includes('WITH RECURSIVE post_descendants'))return {rows:noCascadeResult?[]:[{blocked:crossAccount}],rowCount:noCascadeResult?0:1};
  if(deleteReady){
   if(sql.includes('FROM story_video_upload_intents'))return {rowCount:1,rows:[{blocked:false}]};
   if(sql.includes('FROM notifications n'))return {rowCount:1,rows:[{blocked:false}]};
   if(sql.includes('DELETE FROM accounts'))return {rowCount:1,rows:[{id:ID}]};
   if(sql.includes('DELETE FROM story_video_uploads')||sql.includes('DELETE FROM stories')||sql.includes('DELETE FROM reels')||sql.includes('DELETE FROM posts'))return {rowCount:0,rows:[]};
  }
  throw Error('unexpected SQL: '+sql);
 },release:e=>released.push(e)};
 const service=load('services/accountDeletionSafe.js',{
  './mediaCleanupStorage':{validateCleanupTarget(){throw Error('not expected')}},
  // Round 6 imports: today's closed gates; the open-gate account lock must not run.
  './identitySchemaReadiness':{IDENTITY_SCHEMA_READY:false,IDENTITY_WRITERS_READY:false},
  './commentV2AccountScopedGate':async()=>{throw Error('UNEXPECTED_OPEN_GATE_LOCK')}
 });
 return {service,client,pool:{connect:async()=>client},calls,released};
}
test('reported comments on another account own Post/Reel must be recognized as evidence',async()=>{
 const h=deletion({reported:true});
 assert.equal(await h.service.deleteOne(h.pool,ID),'DEFERRED_POST_REEL_REPORT_EVIDENCE');
 const sql=h.calls.find(x=>x.includes('FROM reports x'));
 assert(sql.includes('LEFT JOIN posts reported_reply_post ON reported_reply_post.id=c.post_id'));
 assert(sql.includes('LEFT JOIN reels reported_reply_reel ON reported_reply_reel.id=rc.reel_id'));
 assert(sql.includes('reported_reply_post.account_id=$1'));
 assert(sql.includes('reported_reply_reel.account_id=$1'));
 assert(!h.calls.some(x=>/DELETE FROM|INSERT INTO/.test(x)));
 assert.equal(h.calls.at(-1),'ROLLBACK');
 assert.equal(h.released.length,1);
 assert.equal(h.released[0],undefined);
});
test('rollback errors during evidence deferral cause client disposal',async()=>{
 const h=deletion({reported:true,badRollback:true});
 await assert.rejects(h.service.deleteOne(h.pool,ID), e=>e.code==='ACCOUNT_DELETION_ROLLBACK_FAILED' && e.cause.message==='rollback-unsafe');
 assert.equal(h.released[0].message,'rollback-unsafe');
});
test('hard deletion defers when replies/interactions from other accounts would be cascaded',async()=>{
 const h=deletion({crossAccount:true});
 assert.equal(await h.service.deleteOne(h.pool,ID),'DEFERRED_CROSS_ACCOUNT_CASCADE_UNREVIEWED');
 const sql=h.calls.find(x=>x.includes('WITH RECURSIVE post_descendants'));
 assert(sql.includes('JOIN post_descendants parent ON child.parent_comment_id=parent.id'));
 assert(sql.includes('JOIN reel_descendants parent ON child.parent_comment_id=parent.id'));
 for(const table of ['comments','reel_comments','reactions','reel_reactions','saved_posts','saved_reels','story_views','notifications']) {
   assert(sql.includes(table),'foreign cascade coverage missing: '+table);
 }
 assert(!h.calls.some(x=>/DELETE FROM|INSERT INTO/.test(x)));
 assert.equal(h.calls.at(-1),'ROLLBACK');
 assert.equal(h.released[0],undefined);
});
test('hard deletion refuses malformed or missing cascade inspection results',async()=>{
 const h=deletion({noCascadeResult:true});
 assert.equal(await h.service.deleteOne(h.pool,ID),'DEFERRED_CROSS_ACCOUNT_CASCADE_UNREVIEWED');
 assert(!h.calls.some(x=>/DELETE FROM|INSERT INTO/.test(x)));
});
for(const [kind,reason] of [
 ['copyright','COPYRIGHT_CASE_RETENTION'],
 ['audio_case','REEL_AUDIO_CASE_RETENTION'],
 ['audio_appeal','REEL_AUDIO_APPEAL_RETENTION'],
 ['music_use','REEL_MUSIC_RIGHTS_RETENTION'],
 ['child_safety','CHILD_SAFETY_RECORD_RETENTION']
])test('hard deletion explicitly defers '+kind+' rights retention before dependent mutation',async()=>{
 const h=deletion({rightsRetention:kind});
 assert.equal(await h.service.deleteOne(h.pool,ID),'DEFERRED_'+reason);
 assert(!h.calls.some(x=>/DELETE FROM|INSERT INTO/.test(x)));
 assert.equal(h.calls.at(-1),'ROLLBACK');
 assert.equal(h.released[0],undefined);
});

test('hard deletion protects text-only child incidents and media references without a cleanup hold',async()=>{
 const h=deletion({rightsRetention:'child_safety'});
 assert.equal(await h.service.deleteOne(h.pool,ID),'DEFERRED_CHILD_SAFETY_RECORD_RETENTION');
 const sql=h.calls.find(q=>q.includes('FROM public.basubasa_child_safety_reports'));
 assert.match(sql,/c.target_account_id=\$1 OR c.media_id=ANY\(\$2::uuid\[\]\)/);
 assert(!h.calls.some(q=>/DELETE FROM|INSERT INTO/.test(q)));assert.equal(h.calls.at(-1),'ROLLBACK');
});
test('hard deletion cannot report successful child-safety deferral after failed rollback',async()=>{
 const h=deletion({rightsRetention:'child_safety',badRollback:true});
 await assert.rejects(h.service.deleteOne(h.pool,ID),e=>e.code==='ACCOUNT_DELETION_ROLLBACK_FAILED');
 assert.equal(h.released.length,1);assert(h.released[0]);
});
test('hard deletion fails closed when only child-safety inspection is unverified',async()=>{
 const h=deletion({unverifiedChild:true});
 assert.equal(await h.service.deleteOne(h.pool,ID),'DEFERRED_LEGAL_RECORD_RETENTION_UNVERIFIED');
 assert(!h.calls.some(q=>/DELETE FROM|INSERT INTO/.test(q)));
});
test('hard deletion fails closed when legal-record retention cannot be verified',async()=>{
 const h=deletion({unverifiedRightsRetention:true});
 assert.equal(await h.service.deleteOne(h.pool,ID),'DEFERRED_LEGAL_RECORD_RETENTION_UNVERIFIED');
 assert(!h.calls.some(x=>/DELETE FROM|INSERT INTO/.test(x)));
 assert.equal(h.calls.at(-1),'ROLLBACK');
 assert.equal(h.released[0],undefined);
});
test('original account-deletion read error survives an additional rollback failure',async()=>{
 const h=deletion({readFailure:true,badRollback:true});
 await assert.rejects(h.service.deleteOne(h.pool,ID),/read-unavailable/);
 assert.equal(h.released[0].message,'rollback-unsafe');
});
function worker({ready={IDENTITY_SCHEMA_READY:false,IDENTITY_WRITERS_READY:false},badRollback=false,execute=false,dbFailure=false,jobFound=false,refs=0,deleteFailure=false,commitFailure=false,updateFailure=false}={}){
 const queries=[],releases=[],calls={connect:0,delete:0};
 const job={media_id:ID,storage_provider:'r2',object_key:'posts/images/example.webp',media_type:'image',mime_type:'image/webp',size_bytes:128,state:'pending',attempt_count:0};
 const client={async query(sql){queries.push(sql);
  if(sql==='ROLLBACK'&&badRollback)throw Error('rollback-unsafe');
  if(sql==='COMMIT'&&commitFailure)throw Error('commit-unknown');
  if(updateFailure&&sql.includes('UPDATE basubasa_account_media_delete_jobs'))throw Error('db-update-failed');
  if(dbFailure&&sql.includes('FROM basubasa_account_media_delete_jobs'))throw Error('query-unavailable');
  if(sql.includes('FROM basubasa_account_media_delete_jobs'))return {rowCount:jobFound?1:0,rows:jobFound?[job]:[]};
  if(sql.includes('COUNT(*)'))return {rowCount:1,rows:[{n:refs}]};
  return {rowCount:1,rows:[]};
 },release:e=>releases.push(e)};
 const mod=load('scripts/accountMediaDeletionWorker.js',{
  dotenv:{config(){}},'../db':{connect:async()=>{calls.connect++;return client}},
  '../services/mediaCleanupStorage':{validateCleanupTarget(){}},
  '../services/mediaCleanupObjectRemover':{removeStoredObject:async()=>{calls.delete++;if(deleteFailure)throw Error('store-failure');return 'REMOVED'}},
  '../services/identitySchemaReadiness':ready
 });
 return {one:mod.one,queries,releases,calls};
}
for(const flags of [
 {IDENTITY_SCHEMA_READY:true,IDENTITY_WRITERS_READY:false},
 {IDENTITY_SCHEMA_READY:false,IDENTITY_WRITERS_READY:true},
 {IDENTITY_SCHEMA_READY:true,IDENTITY_WRITERS_READY:true}
])test('active or partial identity readiness refuses physical deletion without opening DB: '+JSON.stringify(flags),async()=>{
 const w=worker({ready:flags});
 assert.equal(await w.one(ID,true),'DEFERRED_PHYSICAL_DELETE_LEASE_REQUIRED');
 assert.equal(w.calls.connect,0);assert.equal(w.calls.delete,0);
 assert.equal(w.releases.length,0);
});
test('dry-run remains possible despite partial identity readiness',async()=>{
 const w=worker({ready:{IDENTITY_SCHEMA_READY:true,IDENTITY_WRITERS_READY:false},jobFound:true});
 assert.equal(await w.one(ID,false),'SAFE_DRY_RUN');
 assert.equal(w.calls.delete,0);
 assert.equal(w.queries.at(-1),'ROLLBACK');
 assert.equal(w.releases[0],undefined);
});
test('missing queued object job rolls back and never deletes storage',async()=>{
 const w=worker({execute:true});
 assert.equal(await w.one(ID,true),'NO_DUE_JOB');
 assert.equal(w.calls.delete,0);
 assert.equal(w.queries.at(-1),'ROLLBACK');
});
test('reference discovered after job claim prevents physical removal',async()=>{
 const w=worker({jobFound:true,refs:1});
 assert.equal(await w.one(ID,true),'STILL_REFERENCED');
 assert.equal(w.calls.delete,0);assert.equal(w.queries.at(-1),'ROLLBACK');
});
test('rollback failure on early deferral discards pooled client and throws actionable error',async()=>{
 const w=worker({badRollback:true});
 await assert.rejects(w.one(ID,true),e=>e.code==='ACCOUNT_MEDIA_ROLLBACK_FAILED');
 assert.equal(w.calls.delete,0);
 assert.equal(w.releases[0].message,'rollback-unsafe');
});
test('original DB failure remains primary while rollback failure still discards connection',async()=>{
 const w=worker({dbFailure:true,badRollback:true});
 await assert.rejects(w.one(ID,true),/query-unavailable/);
 assert.equal(w.releases[0].message,'rollback-unsafe');
});
test('on legacy-closed gates, successful job records COMMIT only after storage removal',async()=>{
 const w=worker({jobFound:true});
 assert.equal(await w.one(ID,true),'COMPLETE_REMOVED');
 assert.equal(w.calls.delete,1);
 assert.equal(w.queries.at(-1),'COMMIT');
 assert.equal(w.releases[0],undefined);
});
test('legacy storage error marks retry, commits and reports no success',async()=>{
 const w=worker({jobFound:true,deleteFailure:true});
 assert.equal(await w.one(ID,true),'RETRY_SCHEDULED');
 assert.equal(w.calls.delete,1);
 assert.equal(w.queries.at(-1),'COMMIT');
});

test('hard-deletion uncertain COMMIT discards client without ROLLBACK',async()=>{
 const h=deletion({deleteReady:true,commitFailure:true});
 await assert.rejects(h.service.deleteOne(h.pool,ID),/commit-unknown/);
 assert.equal(h.calls.filter(q=>q==='COMMIT').length,1);
 assert.equal(h.calls.at(-1),'COMMIT');
 assert.equal(h.calls.includes('ROLLBACK'),false);
 assert.equal(h.released[0].message,'commit-unknown');
});
test('account-media completed storage removal and failed COMMIT cannot become retry success',async()=>{
 const w=worker({jobFound:true,commitFailure:true});
 await assert.rejects(w.one(ID,true),/commit-unknown/);
 assert.equal(w.calls.delete,1);
 assert.equal(w.queries.filter(q=>q.includes('UPDATE basubasa_account_media_delete_jobs')).length,1);
 assert(w.queries.some(q=>q.includes("state='complete'")));
 assert(!w.queries.some(q=>q.includes("state='retry'")));
 assert.equal(w.releases[0].message,'commit-unknown');
});
test('account-media retry COMMIT failure does not falsely report RETRY_SCHEDULED',async()=>{
 const w=worker({jobFound:true,deleteFailure:true,commitFailure:true});
 await assert.rejects(w.one(ID,true),/commit-unknown/);
 assert.equal(w.calls.delete,1);
 assert.equal(w.releases[0].message,'commit-unknown');
});
test('account-media SQL UPDATE failure after storage removal preserves error',async()=>{
 const w=worker({jobFound:true,updateFailure:true});
 await assert.rejects(w.one(ID,true),/db-update-failed/);
 assert.equal(w.calls.delete,1);
 assert.equal(w.queries.at(-1),'ROLLBACK');
 assert.equal(w.releases[0],undefined);
});
