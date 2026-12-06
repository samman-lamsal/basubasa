'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const root=path.resolve(__dirname,'../backend');
const id=n=>n.toString(16).padStart(8,'0')+'-0000-4000-8000-000000000001';
function load(rel,deps,extra={}){const m={exports:{}};const req=x=>{if(x==='../services/safeErrorLog'||x==='./safeErrorLog')return {logError(){}};if(!(x in deps))throw Error('Unexpected import '+x);return deps[x];};vm.runInNewContext(fs.readFileSync(path.join(root,rel),'utf8'),{module:m,require:req,console:{log(){},error(){}},process:{env:{},argv:[]},Buffer,...extra},{filename:rel});return m.exports;}
const locks=load('services/accountScopedCoordination.js',{});
function moderation(ready=true){return load('services/reportWriterCoordination.js',{'./identitySchemaReadiness':{IDENTITY_SCHEMA_READY:ready,IDENTITY_WRITERS_READY:ready},'./accountScopedCoordination':locks});}
const input={reportId:id(90),user:{id:id(1),sessionId:id(91),authVersion:0},role:{accountId:id(1),role:'moderator'},removeContent:false};
function fixture(kind='comments',mutate=()=>{}){
 const report={id:id(90),reporter_account_id:id(2),reviewed_by_account_id:id(1),status:'reviewing',post_id:null,comment_id:null,reel_id:null,reel_comment_id:null};
 report[{posts:'post_id',comments:'comment_id',reels:'reel_id',reel_comments:'reel_comment_id'}[kind]]=id(80);
 const data={reports:{[id(90)]:report},posts:{[id(81)]:{id:id(81),account_id:id(4),media_id:id(83)}},comments:{},reels:{[id(81)]:{id:id(81),account_id:id(4),video_media_id:id(83),thumbnail_media_id:null}},reel_comments:{},media_assets:{[id(83)]:{id:id(83),owner_account_id:kind==='posts'||kind==='reels'?id(3):id(4)}},anonymous_aliases:{[id(84)]:{id:id(84),account_id:id(6),context_id:id(81)}}};
 data[kind][id(80)]={id:id(80),account_id:id(3),...(kind.endsWith('comments')?{parent_comment_id:id(82),[kind==='comments'?'post_id':'reel_id']:id(81)}:{[kind==='posts'?'media_id':'video_media_id']:id(83)})};
 if(kind.endsWith('comments'))data[kind][id(82)]={id:id(82),account_id:id(5),parent_comment_id:null,[kind==='comments'?'post_id':'reel_id']:id(81)};
 const notices=[{id:id(85),recipient_account_id:id(7),actor_account_id:null,actor_anonymous_alias_id:id(84)}];
 const calls=[];let sessionReads=0;
 const client={async query(sql,args){calls.push({sql,args});mutate({sql,args,data,notices,sessionReads});
  if(sql.includes('advisory'))return {};
  if(sql.includes('FROM public.accounts'))return {rowCount:args[0].length,rows:args[0].map(x=>({id:x,role:x===id(1)?'moderator':'user',status:'active',auth_version:0,deactivated_at:null,deletion_requested_at:null}))};
  if(sql.includes('FROM public.basubasa_lock_session_for_share(')){sessionReads++;return {rowCount:1,rows:[{id:id(91)}]};}
  if(sql.includes('FROM public.notifications'))return {rowCount:notices.length,rows:JSON.parse(JSON.stringify(notices))};
  const match=/FROM public\.(\w+) WHERE id=\$1/.exec(sql);assert(match,sql);const row=data[match[1]][args[0]];return {rowCount:row?1:0,rows:row?[JSON.parse(JSON.stringify(row))]:[]};
 }};return {client,calls,data,notices};
}
for(const kind of ['posts','comments','reels','reel_comments'])test('complete '+kind+' discovery precedes locks and revalidates',async()=>{const h=fixture(kind);await moderation().reportWriterCoordination(h.client,input);const first=h.calls.findIndex(x=>x.sql.includes('advisory')),row=h.calls.findIndex(x=>x.sql.includes('FOR UPDATE'));assert(first>0&&row>first);const ids=h.calls.filter(x=>x.sql.includes('advisory')).map(x=>x.args[0]);assert.deepEqual(ids,[...ids].sort());for(const n of (kind.endsWith('comments')?[1,2,3,4]:[1,2,3]))assert(ids.includes(id(n)));if(kind.endsWith('comments'))assert(ids.includes(id(5)));assert.equal(h.calls.filter(x=>x.sql.includes('FROM public.basubasa_lock_session_for_share(')).length,2);});
test('changed content owner aborts without extending locks',async()=>{let changed=false;const h=fixture('comments',({sql,data})=>{if(!changed&&sql==='SELECT id FROM public.reports WHERE id=$1 FOR UPDATE'){data.comments[id(80)].account_id=id(8);changed=true;}});await assert.rejects(moderation().reportWriterCoordination(h.client,input),e=>e.code==='MODERATION_SCOPE_UNAVAILABLE');assert(!h.calls.some(x=>x.sql.includes('advisory')&&x.args[0]===id(8)));});
test('destructive discovery returns the exact notification delete set without widening the account lock set',async()=>{const h=fixture('posts');const graph=await moderation().discover(h.client,id(90),id(1),true);assert.equal(JSON.stringify(graph.notices.map(n=>n.id)),JSON.stringify([id(85)]));assert.equal(JSON.stringify(graph.ids),JSON.stringify([id(1),id(2),id(3)].sort()));assert(!graph.ids.includes(id(6))&&!graph.ids.includes(id(7)));});
test('oversized discovered scope fails before any advisory or row lock',async()=>{const h=fixture();for(let n=0;n<10000;n++)h.notices.push({id:id(0x100000+n),recipient_account_id:id(7),actor_account_id:null,actor_anonymous_alias_id:null});await assert.rejects(moderation().discover(h.client,id(90),id(1),true));assert(!h.calls.some(x=>x.sql.includes('advisory')||x.sql.includes('FOR UPDATE')));});
test('revoked or expired session fails closed',async()=>{const h=fixture();const q=h.client.query;h.client.query=async(s,a)=>s.includes('FROM public.basubasa_lock_session_for_share(')?{rowCount:0,rows:[]}:q(s,a);await assert.rejects(moderation().reportWriterCoordination(h.client,input),e=>e.code==='MODERATION_SCOPE_UNAVAILABLE');});
test('session expiry during graph lock waits fails final check',async()=>{const h=fixture();const q=h.client.query;let n=0;h.client.query=async(s,a)=>s.includes('FROM public.basubasa_lock_session_for_share(')&&++n===2?{rowCount:0,rows:[]}:q(s,a);await assert.rejects(moderation().reportWriterCoordination(h.client,input),e=>e.code==='MODERATION_SCOPE_UNAVAILABLE');});
test('admin-only sanction refuses moderator after locking current account',async()=>{const h=fixture();await assert.rejects(moderation().reportWriterCoordination(h.client,{...input,adminOnly:true}),e=>e.code==='MODERATION_SCOPE_UNAVAILABLE');});
test('missing referenced parent fails before advisory acquisition',async()=>{const h=fixture('comments');delete h.data.comments[id(82)];await assert.rejects(moderation().reportWriterCoordination(h.client,input),e=>e.code==='MODERATION_SCOPE_UNAVAILABLE');assert(!h.calls.some(x=>x.sql.includes('advisory')||x.sql.includes('FOR UPDATE')));});
test('missing linked media asset fails before advisory acquisition',async()=>{const h=fixture('posts');delete h.data.media_assets[id(83)];await assert.rejects(moderation().reportWriterCoordination(h.client,input),e=>e.code==='MODERATION_SCOPE_UNAVAILABLE');assert(!h.calls.some(x=>x.sql.includes('advisory')||x.sql.includes('FOR UPDATE')));});
test('missing content alias during discovery cannot shrink account scope silently',async()=>{const h=fixture('posts');h.data.posts[id(80)].anonymous_alias_id=id(99);await assert.rejects(moderation().discover(h.client,id(90),id(1),true),e=>e.code==='MODERATION_SCOPE_UNAVAILABLE');assert(!h.calls.some(x=>x.sql.includes('advisory')||x.sql.includes('FOR UPDATE')));});
test('destructive removal locks root, media, comments, then the exact notification set in id order',async()=>{const h=fixture('comments');await moderation().reportWriterCoordination(h.client,{...input,removeContent:true});const ix=t=>h.calls.findIndex(x=>x.sql.includes('FROM public.'+t+' ')&&x.sql.includes('FOR UPDATE'));const p=ix('posts'),m=ix('media_assets'),c=ix('comments'),n=h.calls.findIndex(x=>x.sql.includes('FROM public.notifications')&&x.sql.includes('ORDER BY id FOR UPDATE'));assert(p>0&&m>p&&c>m&&n>c,JSON.stringify([p,m,c,n]));assert(!h.calls.some(x=>x.sql.includes('FROM public.anonymous_aliases')&&x.sql.includes('FOR UPDATE')));assert(h.calls.findIndex(x=>x.sql.includes('advisory'))<p);});
test('notification inserted after discovery makes destructive removal fail closed',async()=>{let seen=false;const h=fixture('posts',({sql,notices})=>{if(!seen&&sql.includes('ORDER BY id FOR UPDATE')){seen=true;notices.push({id:id(86),recipient_account_id:id(3),actor_account_id:null,actor_anonymous_alias_id:null});}});await assert.rejects(moderation().reportWriterCoordination(h.client,{...input,removeContent:true}),e=>e.code==='MODERATION_SCOPE_UNAVAILABLE');assert(seen);});
test('destructive removal keeps V1 closed-gate no-op',async()=>{const h=fixture('posts');await moderation(false).reportWriterCoordination(h.client,{...input,removeContent:true});assert.equal(h.calls.length,0);});
test('closed readiness gates preserve existing flow without SQL',async()=>{const h=fixture();await moderation(false).reportWriterCoordination(h.client,input);assert.equal(h.calls.length,0);});


// Owner-set acceptance: arbitrary-depth ancestors and linked identity aliases
// must be discovered before the *first* account advisory lock.
test('nested comment ancestry discovers grandparent and great-grandparent owners',async()=>{
 const h=fixture('comments');
 h.data.comments[id(82)].parent_comment_id=id(70);
 h.data.comments[id(70)]={id:id(70),account_id:id(10),parent_comment_id:id(71),post_id:id(81)};
 h.data.comments[id(71)]={id:id(71),account_id:id(11),parent_comment_id:null,post_id:id(81)};
 await moderation().reportWriterCoordination(h.client,input);
 const lockIds=h.calls.filter(x=>x.sql.includes('advisory')).map(x=>x.args[0]);
 assert(lockIds.includes(id(10))&&lockIds.includes(id(11)));
 assert.deepEqual(lockIds,[...lockIds].sort());
});
test('nested reel reply ancestry discovers grandparent owner',async()=>{
 const h=fixture('reel_comments');
 h.data.reel_comments[id(82)].parent_comment_id=id(70);
 h.data.reel_comments[id(70)]={id:id(70),account_id:id(10),parent_comment_id:null,reel_id:id(81)};
 await moderation().reportWriterCoordination(h.client,input);
 assert(h.calls.some(x=>x.sql.includes('advisory')&&x.args[0]===id(10)));
});
for(const [label,setup] of [
 ['cyclic parent chain',h=>h.data.comments[id(82)].parent_comment_id=id(80)],
 ['parent attached to another post',h=>h.data.comments[id(82)].post_id=id(100)],
 ['missing grandparent',h=>h.data.comments[id(82)].parent_comment_id=id(200)],
 ['missing root id',h=>h.data.comments[id(80)].post_id=null],
 ['cross-account alias',h=>h.data.comments[id(80)].anonymous_alias_id=id(84)],
 ['missing referenced alias',h=>{h.data.comments[id(80)].anonymous_alias_id=id(84);delete h.data.anonymous_aliases[id(84)];}],
 ['multiple report targets',h=>h.data.reports[id(90)].reel_id=id(81)],
 ['report without a target',h=>h.data.reports[id(90)].comment_id=null],
])test('discovery rejects '+label+' before any lock',async()=>{
 const h=fixture('comments');setup(h);
 await assert.rejects(moderation().reportWriterCoordination(h.client,input),e=>e.code==='MODERATION_SCOPE_UNAVAILABLE');
 assert(!h.calls.some(x=>x.sql.includes('advisory')||x.sql.includes('FOR UPDATE')));
});
test('correctly owned anonymous alias is locked with comment account',async()=>{
 const h=fixture('comments');h.data.comments[id(80)].anonymous_alias_id=id(84);h.data.anonymous_aliases[id(84)].account_id=id(3);h.data.anonymous_aliases[id(84)].context_id=id(81);
 await moderation().reportWriterCoordination(h.client,input);
 assert(h.calls.some(x=>x.sql.includes('FROM public.anonymous_aliases')));
 assert(h.calls.some(x=>x.sql.includes('advisory')&&x.args[0]===id(3)));
});

// Context-bound alias and media ownership are independent from account lock
// coverage. Reject an unrelated context even when the account matches.
for(const kind of ['posts','comments','reels','reel_comments']){
 test(kind+' rejects same-account alias reused for another context before locking',async()=>{
  const h=fixture(kind);
  h.data[kind][id(80)].anonymous_alias_id=id(84);
  h.data.anonymous_aliases[id(84)].account_id=id(3);
  h.data.anonymous_aliases[id(84)].context_id=id(199);
  await assert.rejects(moderation().reportWriterCoordination(h.client,input),e=>e.code==='MODERATION_SCOPE_UNAVAILABLE');
  assert(!h.calls.some(x=>x.sql.includes('advisory')||x.sql.includes('FOR UPDATE')));
 });
 test(kind+' accepts context-bound alias',async()=>{
  const h=fixture(kind);
  h.data[kind][id(80)].anonymous_alias_id=id(84);
  h.data.anonymous_aliases[id(84)].account_id=id(3);
  h.data.anonymous_aliases[id(84)].context_id=kind==='posts'||kind==='reels'?id(80):id(81);
  await moderation().reportWriterCoordination(h.client,input);
  assert(h.calls.some(x=>x.sql.includes('advisory')&&x.args[0]===id(3)));
 });
}
for(const kind of ['posts','reels'])test(kind+' rejects cross-account uploaded media before locking',async()=>{
 const h=fixture(kind);h.data.media_assets[id(83)].owner_account_id=id(25);
 await assert.rejects(moderation().reportWriterCoordination(h.client,input),e=>e.code==='MODERATION_SCOPE_UNAVAILABLE');
 assert(!h.calls.some(x=>x.sql.includes('advisory')||x.sql.includes('FOR UPDATE')));
});
test('missing alias context cannot authorize a comment identity',async()=>{
 const h=fixture('comments');h.data.comments[id(80)].anonymous_alias_id=id(84);
 h.data.anonymous_aliases[id(84)].account_id=id(3);
 delete h.data.anonymous_aliases[id(84)].context_id;
 await assert.rejects(moderation().reportWriterCoordination(h.client,input),e=>e.code==='MODERATION_SCOPE_UNAVAILABLE');
 assert(!h.calls.some(x=>x.sql.includes('advisory')||x.sql.includes('FOR UPDATE')));
});

test('oversized nested ancestor account set fails before locking',async()=>{
 const h=fixture('comments');let parent=id(82);
 for(let i=300;i<317;i++){
  h.data.comments[parent].parent_comment_id=id(i);
  h.data.comments[id(i)]={id:id(i),account_id:id(100+i),parent_comment_id:null,post_id:id(81)};
  parent=id(i);
 }
 await assert.rejects(moderation().reportWriterCoordination(h.client,input));
 assert(!h.calls.some(x=>x.sql.includes('advisory')||x.sql.includes('FOR UPDATE')));
});

for(const name of ['claim','dismiss','resolve','remove-content','suspend-account','ban-account','restrict-account'])test('route '+name+' invokes coordination before any report mutation and rolls back failure',async()=>{
 const calls=[],routes={},r={get(){},post(url,...hs){routes[url]=hs.at(-1);}};let seen;
 const client={query:async s=>{calls.push(s);return {};},release:()=>calls.push('RELEASE')};
 load('routes/moderation.js',{'express':{Router:()=>r},'../db':{connect:async()=>client},'../services/reportWriterCoordination':{reportWriterCoordination:async(c,x)=>{assert.equal(c,client);seen=x;throw Error('refusal');}},'../services/moderationActorTransactionGuard':{assertModerationActorInTransaction:async()=>{throw Error('should not reach guard')},sendModerationAuthFailure:()=>false},'../services/commentV2AccountScopedGate':()=>{},'../middleware/auth':()=>{},'../middleware/requireModerator':()=>{},'../middleware/requireAdmin':()=>{}});
 const res={status(){return this;},json(){return this;}};await routes['/reports/:reportId/'+name]({params:{reportId:id(90)},body:{note:'review',durationHours:1},user:input.user,moderator:input.role,admin:{...input.role,role:'admin'}},res);
 assert(seen);assert.equal(seen.adminOnly,name==='ban-account');assert.equal(seen.removeContent,name==='remove-content');assert.deepEqual(calls,['BEGIN','ROLLBACK','RELEASE']);
});
function worker(file,{badRollback=false,execute=false,ready=false,full=false,readiness=null}={}){
 const calls=[],released=[];let removed=0;
 const media={id:id(80),owner_account_id:id(1),deleted_at:'synthetic',media_type:'image',mime_type:'image/webp'};
 const job={state:'tombstoned',storage_provider_snapshot:'local',object_key_snapshot:'synthetic',media_type_snapshot:'image',mime_type_snapshot:'image/webp',size_bytes_snapshot:1};
 const client={async query(s){calls.push(s);if(s==='ROLLBACK'&&badRollback)throw Error('rollback failed');if(!full)return {rowCount:0,rows:[]};if(s.includes('SELECT *')&&s.includes('FROM media_assets'))return {rowCount:1,rows:[media]};if(s.includes('SELECT *')&&s.includes('cleanup_queue'))return {rowCount:1,rows:[job]};if(s.includes('AS active_hold'))return {rowCount:1,rows:[{object_owners:1}]};return {rowCount:1,rows:[]};},release:e=>released.push(e)};
 const deps={'dotenv':{config(){}},'node:assert/strict':assert,'../db':{connect:async()=>client},'../services/mediaWriterCoordination':async()=>()=>{},'../services/identitySchemaReadiness':readiness||{IDENTITY_SCHEMA_READY:ready,IDENTITY_WRITERS_READY:ready},'../services/mediaCleanupStorage':{validateCleanupTarget:()=>({provider:'local',key:'synthetic',sizeBytes:1})},'../services/mediaCleanupObjectRemover':{removeStoredObject:async()=>{removed++;throw Error('must not delete');}}};
 return {module:load('scripts/'+file,deps,{process:{env:{},argv:execute?['--execute']:[]}}),calls,released,removed:()=>removed};
}
for(const [file,fn] of [['mediaCleanupTombstone.js','processCandidate'],['mediaCleanupDeleteWorker.js','processOne']])for(const badRollback of [false,true])test(file+' rollback disposal '+badRollback,async()=>{
 const h=worker(file,{badRollback});
 if (badRollback) await assert.rejects(h.module[fn](id(80)),e=>e.code==='CLEANUP_ROLLBACK_FAILED');
 else assert.equal(await h.module[fn](id(80)),'MISSING_MEDIA');
 assert.equal(h.calls.at(-1),'ROLLBACK');assert.equal(h.released.length,1);
 assert.equal(h.released[0]?.message,badRollback?'rollback failed':undefined);
 assert.equal(h.removed(),0);
});
test('activated account scope defers physical deletion without storage calls or commit',async()=>{const h=worker('mediaCleanupDeleteWorker.js',{execute:true,ready:true,full:true});assert.equal(await h.module.processOne(id(80)),'DEFERRED_PHYSICAL_DELETE_TRANSACTION_BOUNDARY');assert.equal(h.removed(),0);assert(!h.calls.includes('COMMIT'));assert.equal(h.calls.at(-1),'ROLLBACK');});

// Partial readiness is not a deployment state; fail closed before physical deletion.
for (const readiness of [{IDENTITY_SCHEMA_READY:true,IDENTITY_WRITERS_READY:false},{IDENTITY_SCHEMA_READY:false,IDENTITY_WRITERS_READY:true}]) {
 test('partial readiness blocks physical deletion: '+JSON.stringify(readiness),async()=>{
  const h=worker('mediaCleanupDeleteWorker.js',{execute:true,full:true,readiness});
  assert.equal(await h.module.processOne(id(80)),'DEFERRED_PHYSICAL_DELETE_TRANSACTION_BOUNDARY');
  assert.equal(h.removed(),0);
  assert.equal(h.calls.at(-1),'ROLLBACK');
  assert.equal(h.released[0],undefined);
 });
}
