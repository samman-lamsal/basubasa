'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const root=path.resolve(__dirname,'../backend');
const A='10000000-0000-4000-8000-000000000001',B='20000000-0000-4000-8000-000000000002',C='30000000-0000-4000-8000-000000000003';
function load(rel,deps={}){const m={exports:{}};vm.runInNewContext(fs.readFileSync(path.join(root,rel),'utf8'),{module:m,require:id=>{if(!(id in deps))throw Error('Unexpected import '+id);return deps[id];},console:{error(){}},process:{env:{}},Buffer},{filename:rel});return m.exports;}
const locks=load('services/accountScopedCoordination.js');
function gate(ready=true){return load('services/commentV2AccountScopedGate.js',{'./identitySchemaReadiness':{IDENTITY_SCHEMA_READY:ready,IDENTITY_WRITERS_READY:ready},'./accountScopedCoordination':locks});}
const tx=load('services/accountWriterTransaction.js',{'./commentV2AccountScopedGate':gate(),'./accountScopedCoordination':locks,
 './accessTokenPolicy':require('../backend/services/accessTokenPolicy'),
 './readCapability':{signedRead:async()=>({outcome:'ok',account:{account_type:'normal',auth_version:2,status:'active',email_verified_at:'synthetic'}})}});
function poolMock(work=(sql)=>({rowCount:1,rows:[{id:sql.includes('basubasa_lock_session_for_share')?C:A}]})){
 const calls=[],released=[];const client={query:async(sql,args)=>{calls.push({sql,args});return work(sql,args);},release:e=>released.push(e)};
 return {client,calls,released,pool:{connect:async()=>client}};
}
test('account keys are normalized, deduplicated, deterministic and schema qualified',async()=>{const h=poolMock();await locks.acquireAccountScopedLocks(h.client,[B,A,B.toUpperCase()]);assert.deepEqual(h.calls.map(x=>x.args[0]),[A,B]);assert(h.calls.every(x=>x.sql.includes('pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(')));});
test('invalid full account set fails before connection or SQL',async()=>{let calls=0;await assert.rejects(tx({connect:async()=>{calls++;}},[A,'invalid'],()=>{}));assert.equal(calls,0);});
test('transaction keeps complete account set on the same client through commit',async()=>{const h=poolMock();await tx(h.pool,[B,A],async c=>{assert.equal(c,h.client);await c.query('MUTATE');return 7;});assert.deepEqual(h.calls.map(x=>x.sql.includes('advisory')?'LOCK':x.sql),['BEGIN','LOCK','LOCK','MUTATE','COMMIT']);assert.equal(h.released.length,1);});
for(const stage of ['LOCK','MUTATE'])test('failure rolls back and releases at '+stage,async()=>{const h=poolMock(sql=>{if(sql===stage||(stage==='LOCK'&&sql.includes('advisory')))throw Error('injected');return {};});await assert.rejects(tx(h.pool,[A],c=>c.query('MUTATE')),/injected/);assert.equal(h.calls.at(-1).sql,'ROLLBACK');assert.equal(h.released.length,1);});

for(const stage of ['BEGIN','COMMIT'])test('transaction uncertainty discards without rollback or replay at '+stage,async()=>{
 const original=Object.assign(Error('acknowledgement lost'),{code:'ECONNRESET'});let work=0;
 const h=poolMock(sql=>{if(sql===stage)throw original;return {};});
 await assert.rejects(tx(h.pool,[A],async c=>{work++;await c.query('MUTATE');}),e=>e===original);
 assert.equal(work,stage==='BEGIN'?0:1);assert(!h.calls.some(x=>x.sql==='ROLLBACK'));
 assert.equal(h.calls.filter(x=>x.sql===stage).length,1);assert.deepEqual(h.released,[original]);
});

test('transaction release failure cannot replace original SQL error or cause a second release',async()=>{
 const original=Object.assign(Error('denied'),{code:'42501'}),h=poolMock();let released=0;
 h.client.release=()=>{released++;throw Error('release failed');};
 await assert.rejects(tx(h.pool,[A],()=>{throw original;}),e=>e===original);
 assert.equal(released,1);assert.equal(h.calls.filter(x=>x.sql==='ROLLBACK').length,1);
});

test('transaction successful commit never rolls back when release fails',async()=>{
 const h=poolMock(),releaseError=Error('release failed');let released=0;
 h.client.release=()=>{released++;throw releaseError;};
 await assert.rejects(tx(h.pool,[A],()=>7),e=>e===releaseError);
 assert.equal(released,1);assert.equal(h.calls.at(-1).sql,'COMMIT');assert(!h.calls.some(x=>x.sql==='ROLLBACK'));
});
test('rollback failure discards connection without replacing original failure',async()=>{const h=poolMock(sql=>{if(sql==='ROLLBACK')throw Error('rollback failed');return {};});await assert.rejects(tx(h.pool,[A],()=>{throw Error('original');}),/original/);assert.equal(h.released[0].message,'rollback failed');});
test('closed identity gates remain no-op for advisory SQL',async()=>{const h=poolMock();await gate(false)(h.client,[A,B]);assert.equal(h.calls.length,0);});
test('media worker discovers owner before lock and refuses changed ownership',async()=>{
 const h=poolMock(sql=>sql.startsWith('SELECT owner_account_id')?{rowCount:1,rows:[{owner_account_id:A}]}:{});
 const worker=load('services/mediaWriterCoordination.js',{'./identitySchemaReadiness':{IDENTITY_SCHEMA_READY:true,IDENTITY_WRITERS_READY:true},'./commentV2AccountScopedGate':gate(),'./accountScopedCoordination':locks});
 const guard=await worker(h.client,C);guard({owner_account_id:A});assert.throws(()=>guard({owner_account_id:B}),e=>e.code==='MEDIA_WRITER_SCOPE_CHANGED');assert(h.calls[0].sql.startsWith('SELECT owner_account_id'));assert(h.calls[1].sql.includes('advisory'));assert.equal(h.calls.length,2);
});
test('media worker closed gates perform no discovery or lock SQL',async()=>{const h=poolMock();const worker=load('services/mediaWriterCoordination.js',{'./identitySchemaReadiness':{IDENTITY_SCHEMA_READY:false,IDENTITY_WRITERS_READY:false},'./commentV2AccountScopedGate':gate(false),'./accountScopedCoordination':locks});const check=await worker(h.client,C);check({});assert.equal(h.calls.length,0);});
test('media owner absence fails before acquiring an invented account key',async()=>{const h=poolMock(()=>({rowCount:0,rows:[]}));const worker=load('services/mediaWriterCoordination.js',{'./identitySchemaReadiness':{IDENTITY_SCHEMA_READY:true,IDENTITY_WRITERS_READY:true},'./commentV2AccountScopedGate':gate(),'./accountScopedCoordination':locks});await assert.rejects(worker(h.client,C),e=>e.code==='MEDIA_WRITER_SCOPE_CHANGED');assert.equal(h.calls.length,1);});
test('Comment V2 proposal and JS use same ordered account key before row locks',()=>{
 const sql=fs.readFileSync(path.resolve(root,'../proposals/030_comment_create_v2_account_scoped.sql'),'utf8');assert(sql.includes("'basubasa:auth-account:v1:' || lock_account::text, 715005"));assert(sql.indexOf('ORDER BY t.account_id')<sql.indexOf('pg_advisory_xact_lock'));assert(sql.indexOf('pg_advisory_xact_lock')<sql.indexOf('ORDER BY id FOR UPDATE'));assert(sql.includes('p.account_id IS DISTINCT FROM owner_id'));assert(sql.includes('parent_row.account_id IS DISTINCT FROM parent_owner'));
 const source=fs.readFileSync(path.join(root,'routes/comments.js'),'utf8'),imports=[],v1=()=>{},r={use(){},get(){},patch(){},delete(){},post(url,...handlers){if(url==='/')assert.equal(handlers.at(-1),v1);}};
 vm.runInNewContext(source,{module:{exports:{}},require:id=>{imports.push(id);if(id==='express')return {Router:()=>r};if(id==='../services/identitySchemaReadiness')return {IDENTITY_SCHEMA_READY:false,IDENTITY_WRITERS_READY:false};if(id==='../services/createComment')return v1;return {};}});
 assert(imports.includes('../services/createComment'));assert(!imports.includes('../services/createCommentV2'));
});

// In-memory scheduling exercises real JS key acquisition; it is NOT PostgreSQL
// locking evidence. Transactions release only on commit/rollback.
function scheduler(){const held=new Map(),waiting=new Map();let serial=0;return {connect:async()=>{const id=++serial,owned=[];return {release(){},async query(sql,args){if(sql.includes('advisory')){const key=args[0];while(held.has(key)&&held.get(key)!==id)await new Promise(resolve=>{const q=waiting.get(key)||[];q.push(resolve);waiting.set(key,q);});held.set(key,id);owned.push(key);}if(sql==='COMMIT'||sql==='ROLLBACK')for(const key of owned){held.delete(key);for(const resolve of waiting.get(key)||[])resolve();waiting.delete(key);}return {};}};}};}
test('opposite account orders serialize without circular acquisition in the JS model',{timeout:2000},async()=>{const p=scheduler(),done=[];await Promise.all([tx(p,[A,B],async()=>done.push('a')),tx(p,[B,A],async()=>done.push('b'))]);assert.equal(done.length,2);});
for(const change of ['blocked','private','deleted'])test('authorization recheck observes queued '+change+' change in the JS model',{timeout:2000},async()=>{
 const p=scheduler();let state='visible',release,entered;const started=new Promise(r=>entered=r),hold=new Promise(r=>release=r);
 const writer=tx(p,[B,A],async()=>{entered();await hold;state=change;});await started;
 const reader=tx(p,[A,B],async()=>state==='visible');release();await writer;assert.equal(await reader,false);
});
test('failed mutation releases model locks for a queued account deletion',{timeout:2000},async()=>{const p=scheduler();await assert.rejects(tx(p,[A,B],async()=>{throw Error('deny');}));assert.equal(await tx(p,[B,A],async()=>true),true);});

function route(rel,h,visible=async()=>({id:C,account_id:B})){
 const routes={};const r={use(){}};for(const verb of ['get','post','patch','delete','head'])r[verb]=(url,...handlers)=>routes[verb+' '+url]=handlers.at(-1);
 const source=fs.readFileSync(path.join(root,rel),'utf8'),m={exports:{}};
 const explicit={'express':{Router:()=>r},'../db':h.pool,'../services/accountWriterTransaction':tx,'../services/commentV2AccountScopedGate':gate(),
 '../services/storyAccess':{UUID:/^[0-9a-f-]{36}$/,visibleStory:visible},'../services/postIdentity':{identityResponseHeaders(){}},
 '../services/storyLifecycleWriter':{isEnabled:()=>false,respond(){throw Error('lifecycle gate closed');}}};
 vm.runInNewContext(source,{module:m,require:id=>explicit[id]||(()=>{}),console:{error(){}},process:{env:{}},Buffer},{filename:rel});return routes;
}
function response(){return {code:200,status(n){this.code=n;return this;},json(body){this.body=body;return this;}};}
for(const [file,key,params,body] of [['routes/posts.js','delete /:postId',{postId:C},{}],['routes/stories.js','delete /:storyId',{storyId:C},{}],['routes/highlights.js','patch /:highlightId',{highlightId:C},{title:'Updated'}]])test(file+' owner write acquires account before mutation and returns after COMMIT',async()=>{
 const h=poolMock(),routes=route(file,h),res=response();await routes[key]({user:{id:A,sessionId:C,authVersion:2,accountType:"normal"},params,body},res);assert.equal(res.code,200);const names=h.calls.map(x=>x.sql);assert.equal(names[0],'BEGIN');assert(names[1].includes('advisory'));const mutation=h.calls.find(x=>/^UPDATE/.test(x.sql.trim()));assert(mutation);assert.equal(names.at(-1),'COMMIT');assert(mutation.args.includes(A));
});
for(const reason of ['blocked','ownership-change'])test('Story view rechecks '+reason+' without inserting or widening lock set',async()=>{
 const h=poolMock();let reads=0;const routes=route('routes/stories.js',h,async(id,viewer,client)=>{reads++;if(reads===1)return {id:C,account_id:B};assert.equal(client,h.client);return reason==='blocked'?null:{id:C,account_id:C};});const res=response();await routes['post /:storyId/view']({params:{storyId:C},user:{id:A,sessionId:C,authVersion:2,accountType:"normal"}},res);assert.equal(res.code,404);assert(!h.calls.some(x=>x.sql.includes('INSERT')));assert.deepEqual(h.calls.filter(x=>x.sql.includes('advisory')).map(x=>x.args[0]),[A,B]);
});
// Round 6: erasure is converted to the account-scoped protocol. With open identity gates it refuses
// (WRITER_COORDINATION_NOT_READY) unless the reviewed HIDE migration is installed, before any row lock.
const openDeletion=(ready=true)=>load('services/accountDeletionSafe.js',{'./mediaCleanupStorage':{validateCleanupTarget(){throw Error('must not reach');}},
 './identitySchemaReadiness':{IDENTITY_SCHEMA_READY:ready,IDENTITY_WRITERS_READY:ready},'./commentV2AccountScopedGate':gate(ready)});
test('hard deletion refuses unreviewed activation before any row lock and rolls back',async()=>{
 const service=openDeletion();
 const h=poolMock(sql=>sql.includes('AS installed')?{rowCount:1,rows:[{installed:false}]}:{rowCount:1,rows:[]});await assert.rejects(service.deleteOne(h.pool,A),e=>e.code==='WRITER_COORDINATION_NOT_READY');assert(!h.calls.some(x=>/FOR UPDATE|DELETE FROM|advisory/.test(x.sql)));assert.equal(h.calls.at(-1).sql,'ROLLBACK');assert.equal(h.released.length,1);
});
test('hard deletion discards the client when rollback after refusal fails',async()=>{
 const service=openDeletion();
 const h=poolMock(sql=>{if(sql==='ROLLBACK')throw Error('rollback failed');return sql.includes('AS installed')?{rowCount:1,rows:[{installed:false}]}:{};});
 await assert.rejects(service.deleteOne(h.pool,A),e=>e.code==='WRITER_COORDINATION_NOT_READY');assert.equal(h.released[0].message,'rollback failed');
});
test('open-gate erasure with HIDE installed takes the account key then the comment-account key before any row lock',async()=>{
 const service=openDeletion();
 const h=poolMock(sql=>sql.includes('AS installed')?{rowCount:1,rows:[{installed:true}]}:sql.includes('FROM accounts WHERE id=$1')?{rowCount:0,rows:[]}:{rowCount:1,rows:[]});
 assert.equal(await service.deleteOne(h.pool,A),'SKIPPED_NOT_DUE');
 const seq=h.calls.map(x=>x.sql.includes("'basubasa:auth-account:v1:'")?'AUTH_KEY':x.sql.includes("'basubasa:comment-account:v2:'")?'COMMENT_KEY':/FOR UPDATE/.test(x.sql)?'ROW_LOCK':null).filter(Boolean);
 assert.deepEqual(seq,['AUTH_KEY','COMMENT_KEY','ROW_LOCK']);
 assert.deepEqual(h.calls.filter(x=>x.sql.includes('advisory')).map(x=>x.args[0]),[A,A]);
});
test('converted source parses and preserves closed readiness and active V1',()=>{
 for(const rel of ['routes/auth.js','routes/posts.js','routes/stories.js','routes/highlights.js','routes/moderation.js','scripts/mediaCleanupTombstone.js','scripts/mediaCleanupDeleteWorker.js'])new vm.Script(fs.readFileSync(path.join(root,rel),'utf8'),{filename:rel});
 const ready=fs.readFileSync(path.join(root,'services/identitySchemaReadiness.js'),'utf8');assert.match(ready,/const IDENTITY_SCHEMA_READY = false/);assert.match(ready,/const IDENTITY_WRITERS_READY = false/);
 const s=fs.readFileSync(path.join(root,'routes/auth.js'),'utf8');assert(s.indexOf('const newAccountId = crypto.randomUUID()')<s.indexOf('INSERT INTO accounts'));assert(s.includes('acquireCommentV2AccountScopedGate(client, [newAccountId])'));
 const m=fs.readFileSync(path.join(root,'routes/moderation.js'),'utf8');assert.equal(m.split('acquireCommentV2AccountScopedGate(client, [req.admin.accountId, accountId])').length-1,2);
});
