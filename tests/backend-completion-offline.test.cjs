'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {spawnSync}=require('node:child_process');
const root=path.resolve(__dirname,'..'),dir=path.join(root,'tools/integrated-evidence-review-20261029');
const {loadApplication,verify}=require(path.join(dir,'application.cjs'));
const {createAdapters,expectCode}=require(path.join(dir,'adapters.cjs'));
const {seed}=require(path.join(dir,'fixtures.cjs'));
const manifest=JSON.parse(fs.readFileSync(path.join(dir,'execution-manifest.json')));
const pool={query(){throw Error('UNEXPECTED_DB_QUERY');},connect(){throw Error('UNEXPECTED_DB_CONNECT');}};
test('actual Express/JWT and 19 source modules load without importing backend/db or querying',()=>{
 const before=process.env.BASUBASA_TRUSTED_LATE_CHILD_INTAKE_ENABLED;
 const app=loadApplication(root,pool,{pins:manifest.sources,late:true});
 assert.ok(app.loaded().includes('backend/middleware/auth.js'));
 assert.ok(app.loaded().includes('backend/services/accountWriterTransaction.js'));
 assert.ok(app.loaded().includes('backend/services/sessionCapability.js'));
 assert.ok(app.loaded().includes('backend/services/moderationActorTransactionGuard.js'));
 assert.equal(require.cache[path.join(root,'backend/db.js')],undefined);
 assert.equal(process.env.BASUBASA_TRUSTED_LATE_CHILD_INTAKE_ENABLED,before);
 assert.equal(app.physicalDeletionEnabled,false);
 assert.equal(app.load('backend/services/identitySchemaReadiness.js').IDENTITY_WRITERS_READY,false);
});
test('JWT is signed and verified by actual jsonwebtoken, not a test verifier',()=>{
 const app=loadApplication(root,pool,{pins:manifest.sources});
 const jwt=require(path.join(root,'backend/node_modules/jsonwebtoken'));
 const token=app.sign('11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222');
 const claims=jwt.verify(token,require(path.join(dir,'application.cjs')).TEST_SECRET,{algorithms:['HS256']});
 assert.equal(claims.authVersion,0);assert.equal(claims.sessionId,'22222222-2222-4222-8222-222222222222');
 assert.throws(()=>jwt.verify(token+'x',require(path.join(dir,'application.cjs')).TEST_SECRET));
});
test('loader refuses direct backend/db execution and unpinned source',()=>{
 const app=loadApplication(root,pool,{pins:manifest.sources});
 assert.throws(()=>app.load('backend/db.js'),/FORBIDDEN/);
 assert.throws(()=>verify(root,'backend/db.js',{}),/UNPINNED/);
 assert.throws(()=>verify(root,'backend/middleware/auth.js',{'backend/middleware/auth.js':'0'.repeat(64)}),/SOURCE_DRIFT/);
});
test('all twelve executable adapters are registered without constructing a client',()=>{
 const adapters=createAdapters({root,pins:manifest.sources,setup:pool,reader:pool,connect(){throw Error('NO_CONNECTION');},lab:'/tmp/none',events:[]});
 assert.deepEqual(Object.keys(adapters),Array.from({length:12},(_,i)=>'A'+String(i+1).padStart(2,'0')));
 assert.ok(Object.values(adapters).every(f=>typeof f==='function'));
});
test('SQLSTATE helper rejects a generic error and always restores savepoint',async()=>{
 const calls=[];const db={async query(sql){calls.push(sql);if(sql==='DENY')throw Object.assign(Error('denied'),{code:'42501'});return {rows:[],rowCount:0};}};
 assert.deepEqual(await expectCode(db,'DENY',[],'42501'),{sqlstate:'42501'});
 assert.deepEqual(calls,['SAVEPOINT expected_error','DENY','ROLLBACK TO SAVEPOINT expected_error','RELEASE SAVEPOINT expected_error']);
 await assert.rejects(expectCode(db,'DENY',[],'55000'),/exact SQLSTATE/);
 await assert.rejects(expectCode(db,'SUCCEED',[],'42501'),/exact SQLSTATE/);
});
test('synthetic fixture rolls back on seed failure and never returns success',async()=>{
 const calls=[];const db={async query(sql){calls.push(sql);if(sql.startsWith('INSERT'))throw Object.assign(Error('fixture'),{code:'23514'});return {rows:[],rowCount:0};}};
 await assert.rejects(seed(db),{code:'23514'});assert.equal(calls.at(-1),'ROLLBACK');assert.ok(!calls.includes('COMMIT'));
});
test('synthetic sessions use distinct unusable refresh hashes required by the schema unique index',async()=>{
 const hashes=[];const db={async query(sql,args){if(sql.startsWith('INSERT INTO public.sessions'))hashes.push(args[2]);return {rows:[],rowCount:1};}};
 await seed(db);assert.equal(hashes.length,3);assert.equal(new Set(hashes).size,3);
 assert.ok(hashes.every(h=>h.startsWith('synthetic-unusable-')));
});
test('current admission gap is reproduced without mislabeling a mock as PG acceptance',async()=>{
 const {admitStoryReportEvidence}=require(path.join(root,'backend/services/storyReportEvidenceAdmission.js'));
 const story='11111111-1111-4111-8111-111111111111',media='22222222-2222-4222-8222-222222222222',owner='33333333-3333-4333-8333-333333333333';let sealRead=false;
 const db={async query(sql){
  if(sql.includes('deletion_seals')){sealRead=true;return {rowCount:1,rows:[{state:'deleting'}]};}
  if(sql.includes('cleanup_queue'))return {rowCount:0,rows:[]};
  if(sql.includes('FROM public.media_assets'))return {rowCount:1,rows:[{id:media,owner_account_id:owner,deleted_at:null,status:'ready'}]};
  return {rowCount:1,rows:[{id:story,media_id:media,account_id:owner}]};
 }};
 assert.equal((await admitStoryReportEvidence(db,story)).allowed,true);assert.equal(sealRead,false);
});

test('advanced synthetic seal setup follows the real fence transition contract',async()=>{
 for(const target of ['sealed','quarantined','deleting','deleted','uncertain']){
  let state=null,token=null;const db={async query(q,p){
   if(q.startsWith('INSERT INTO public.basubasa_media_deletion_seals_v1')){assert.match(q,/'sealed'/);state='sealed';}
   if(q.startsWith('UPDATE public.basubasa_media_deletion_seals_v1')){
    const next=q.match(/SET state='(\w+)'/)[1];
    assert.ok((state==='sealed'&&['quarantined','deleting'].includes(next))||(state==='deleting'&&['deleted','uncertain'].includes(next)));
    if(next==='deleting'){assert.match(p[1],/^[0-9a-f-]{36}$/);token=p[1];}
    if(['deleted','uncertain'].includes(next)){assert.ok(token);assert.match(q,/token=NULL/);token=null;}
    if(next==='deleted')assert.match(q,/deleted_at=clock_timestamp\(\)/);state=next;
   }
   return {rowCount:1,rows:[]};
  }};await seed(db,{seal:target});assert.equal(state,target);
 }
});
test('candidate remains different from installed source and source-bound reference matches',()=>{
 const installed=fs.readFileSync(path.join(root,'backend/services/storyReportEvidenceAdmission.js'));
 const reference=fs.readFileSync(path.join(dir,'reference/storyReportEvidenceAdmission.ORIGINAL.js'));
 assert.deepEqual(installed,reference);
 assert.notDeepEqual(installed,fs.readFileSync(path.join(dir,'candidate/backend/services/storyReportEvidenceAdmission.js')));
});
test('lock inversion evidence includes the nested media hold guard',()=>{
 const schema=fs.readFileSync(path.join(root,'runner/references/schema-only.sql'),'utf8');
 const hold=fs.readFileSync(path.join(root,'review_proposals/20261029_story_hold_fk_compatible_consolidated_REVIEW_ONLY.sql'),'utf8');
 assert.match(schema,/basubasa_cleanup_hold_guard_v1[\s\S]*?FOR SHARE OF m/);
 assert.match(hold,/FROM public.basubasa_media_deletion_seals_v1[\s\S]*?FOR UPDATE/);
 assert.match(hold,/INSERT INTO public.basubasa_media_cleanup_holds/);
});
test('execution entry without owner authorization is inert',()=>{
 const r=spawnSync(process.execPath,[path.join(dir,'execute.cjs')],{encoding:'utf8',timeout:5000,env:{SystemRoot:process.env.SystemRoot}});
 assert.equal(r.status,2);assert.match(r.stderr,/No execution/);
});
test('frozen 33-source manifest is preserved exactly',()=>{
 assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(dir,'FROZEN_DRAFT_MANIFEST_REFERENCE.json'))).digest('hex'),'3300b5eb04bc05b9017a18ba0041e0ce50c160df617710a2ba2effb7733829ff');
});
test('account erasure binds each retained-record query with its exact PostgreSQL parameter count',async()=>{
 // Round 6: with and without the HIDE migration installed, the child-safety retention blocker
 // must defer erasure before any mutation, and HIDE must never run before the blockers pass.
 for(const hideInstalled of [false,true]){
 const vm=require('node:vm'),mod={exports:{}};const calls=[];
 const aid='11111111-1111-4111-8111-111111111111';
 const client={async query(sql,params=[]){
   const expected=Math.max(0,...[...sql.matchAll(/\$(\d+)/g)].map(m=>Number(m[1])));
   assert.equal(params.length,expected,'would raise PostgreSQL 08P01: '+sql);calls.push(sql);
   if(sql.includes('AS installed'))return {rowCount:1,rows:[{installed:hideInstalled}]};
   if(sql.includes('SELECT id FROM accounts'))return {rowCount:1,rows:[{id:aid}]};
   if(sql.includes('FROM media_assets WHERE owner_account_id')||sql.startsWith('SELECT id FROM public.'))return {rowCount:0,rows:[]};
   if(sql.includes(' AS blocked'))return {rowCount:1,rows:[{blocked:sql.includes('basubasa_child_safety_reports')}]};
   return {rowCount:0,rows:[]};
 },release(e){assert.equal(e,undefined);}};
 vm.runInNewContext(fs.readFileSync(path.join(root,'backend/services/accountDeletionSafe.js'),'utf8'),{module:mod,require:name=>{
   if(name==='./mediaCleanupStorage')return {validateCleanupTarget(){throw Error('UNEXPECTED_STORAGE_PATH');}};
   // Today's source flags (closed gates): the account-scoped open-gate lock must not run.
   if(name==='./identitySchemaReadiness')return {IDENTITY_SCHEMA_READY:false,IDENTITY_WRITERS_READY:false};
   if(name==='./commentV2AccountScopedGate')return async()=>{throw Error('UNEXPECTED_OPEN_GATE_LOCK');};
   throw Error(name);
 }});
 assert.equal(await mod.exports.deleteOne({connect:async()=>client},aid),'DEFERRED_CHILD_SAFETY_RECORD_RETENTION');
 assert.equal(calls.at(-1),'ROLLBACK');assert.ok(!calls.some(q=>/^(INSERT|DELETE|UPDATE)\b/.test(q.trim())));
 assert.ok(!calls.some(q=>q.includes('basubasa_account_erasure_hide_v1($1')),'HIDE never runs before retention blockers pass');
 }
});
