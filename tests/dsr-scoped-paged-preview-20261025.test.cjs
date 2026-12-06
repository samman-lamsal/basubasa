'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {collectScopedPagedPreview, pagedSql,PAGE_ROWS,MAX_TOTAL_ROWS}=require('../backend/services/dsrScopedPagedPreview');
const {CATEGORY_PLAN,READER_LOGIN}=require('../backend/services/dsrAccountSnapshotV1');
const REQUEST='11111111-1111-4111-8111-111111111111';
const ACCOUNT='22222222-2222-4222-8222-222222222222';
const OTHER='33333333-3333-4333-8333-333333333333';
const id=n=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const owners={account:'id',profile:'account_id',following:'follower_account_id',follow_requests_sent:'requester_account_id',blocked_accounts:'blocker_account_id',received_notifications:'recipient_account_id',uploaded_media:'owner_account_id',story_views_made:'viewer_account_id',user_reports:'reporter_account_id',illegal_reports_submitted:'reporter_account_id'};
function row(name,n,owner=ACCOUNT){
 const p=CATEGORY_PLAN[name];const r=Object.fromEntries(p.columns.map(c=>[c,null]));
 if(name!=='highlight_items')r[owners[name]||'account_id']=owner;
 if('id' in r)r.id=name==='account'?owner:id(n);
 if(name==='posts')r.content=`post-${n}`;
 if(name==='highlight_items'){r.highlight_id=id(1);r.story_id=id(n);}
 return r;
}
function fake({data={},role=READER_LOGIN,status='processing',requestOwner=ACCOUNT,commitFails=false,queryFails=false}={}){
 const queries=[],released=[];
 const client={async query(sql,args){
   queries.push({sql,args});
   if(sql.startsWith('BEGIN')||sql.startsWith('SET LOCAL')||sql==='ROLLBACK')return {rowCount:0,rows:[]};
   if(sql==='COMMIT'){if(commitFails)throw Error('commit acknowledgment unknown');return {rowCount:0,rows:[]};}
   if(sql.startsWith('SELECT current_user'))return {rowCount:1,rows:[{current_role:role,login_role:role,read_only:'on'}]};
   if(sql.startsWith('SELECT id,account_id,request_type,status'))return {rowCount:1,rows:[{id:REQUEST,account_id:requestOwner,request_type:'access',status}]};
   const entry=Object.entries(CATEGORY_PLAN).find(([,p])=>sql.includes(`FROM public."${p.table}" t`));
   if(!entry)throw Error('Unknown query: '+sql);
   if(queryFails && entry[0]==='posts')throw Error('forced PG failure');
   const list=data[entry[0]]??(entry[0]==='account'?[row('account',1)]:[]);
   return {rowCount:list.slice(args[2],args[2]+args[1]).length,rows:list.slice(args[2],args[2]+args[1])};
 },release(err){released.push(err)}};
 return {pool:{connect:async()=>client},queries,released};
}
test('trusted 24-category paged SQL uses only static identifiers and placeholders',()=>{
 assert.equal(Object.keys(CATEGORY_PLAN).length,24);
 for(const plan of Object.values(CATEGORY_PLAN)){
  const sql=pagedSql(plan);
  assert.match(sql,/LIMIT \$2::integer OFFSET \$3::integer/);
  assert.doesNotMatch(sql,/SELECT \*|password_hash|token_hash|object_key|encrypted_payload/i);
 }
 assert.throws(()=>pagedSql({table:'accounts; DROP TABLE accounts'}),/Unapproved/);
});
test('3001 posts paginate without truncation; stable manifest, scoped preview stays unapproved',async()=>{
 const posts=Array.from({length:3001},(_,i)=>row('posts',i+1));
 const h=fake({data:{posts}});
 const out=await collectScopedPagedPreview({pool:h.pool,requestId:REQUEST,accountId:ACCOUNT});
 assert.equal(out.manifest.posts.rows,3001);
 assert.equal(out.totalRows,3002);
 assert.equal(out.ready,false);assert.equal(out.scopeComplete,false);assert.equal(out.previewOnly,true);
 assert.equal(out.parts.filter(x=>x.category==='posts').flatMap(x=>JSON.parse(x.plaintext).rows).length,3001);
 assert.equal(h.queries.filter(x=>x.sql.includes('FROM public."posts" t')).length,13);
 assert(h.queries.filter(x=>x.sql.includes('FROM public."posts" t')).every(x=>x.args[0]===ACCOUNT && x.args[1]===PAGE_ROWS+1));
 assert.deepEqual(h.released,[undefined]);
 assert(out.parts.every(x=>x.bytes<=1024*1024));
});
test('all queries run inside same repeatable-read read-only transaction',async()=>{
 const h=fake(); await collectScopedPagedPreview({pool:h.pool,requestId:REQUEST,accountId:ACCOUNT});
 assert.equal(h.queries[0].sql,'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
 assert.equal(h.queries.at(-1).sql,'COMMIT');
 assert(h.queries.some(x=>x.sql.includes("transaction_timeout")));
});
test('cross-owner row in later page fails closed with rollback',async()=>{
 const posts=Array.from({length:270},(_,i)=>row('posts',i+1));posts[260].account_id=OTHER;
 const h=fake({data:{posts}});
 await assert.rejects(collectScopedPagedPreview({pool:h.pool,requestId:REQUEST,accountId:ACCOUNT}),/Cross-account/);
 assert(h.queries.some(x=>x.sql==='ROLLBACK'));assert(h.released[0] instanceof Error);
});
test('duplicate ordering keys fail closed across pages',async()=>{
 const posts=Array.from({length:270},(_,i)=>row('posts',i+1));posts[260].id=posts[4].id;
 const h=fake({data:{posts}});
 await assert.rejects(collectScopedPagedPreview({pool:h.pool,requestId:REQUEST,accountId:ACCOUNT}),/Duplicate/);
});
test('highlight item ownership is checked against exported owned highlight ids',async()=>{
 const h=fake({data:{highlight_items:[row('highlight_items',1)]}});
 await assert.rejects(collectScopedPagedPreview({pool:h.pool,requestId:REQUEST,accountId:ACCOUNT}),/highlight ownership/);
 const good=fake({data:{highlights:[row('highlights',1)],highlight_items:[row('highlight_items',1)]}});
 const out=await collectScopedPagedPreview({pool:good.pool,requestId:REQUEST,accountId:ACCOUNT});
 assert.equal(out.manifest.highlight_items.rows,1);
});
test('untrusted role and request state are blocked before data reads',async()=>{
 for(const h of [fake({role:'socialapp'}),fake({status:'pending'}),fake({requestOwner:OTHER})]){
  await assert.rejects(collectScopedPagedPreview({pool:h.pool,requestId:REQUEST,accountId:ACCOUNT}));
  assert(!h.queries.some(x=>x.sql.includes('FROM public."posts" t')));
 }
});
test('one scoped oversized row is not accepted',async()=>{
 const p=row('posts',1);p.content='X'.repeat(1024*1024);
 const h=fake({data:{posts:[p]}});
 await assert.rejects(collectScopedPagedPreview({pool:h.pool,requestId:REQUEST,accountId:ACCOUNT}),/Oversized/);
});
test('bounded maximum rows fails closed with no partial result',async()=>{
 const posts=Array.from({length:MAX_TOTAL_ROWS},(_,i)=>row('posts',i+1));
 const h=fake({data:{posts}});
 await assert.rejects(collectScopedPagedPreview({pool:h.pool,requestId:REQUEST,accountId:ACCOUNT}),/total row limit/);
 assert(h.queries.some(x=>x.sql==='ROLLBACK'));
});
test('unknown COMMIT outcome never triggers rollback or retry',async()=>{
 const h=fake({commitFails:true});
 await assert.rejects(collectScopedPagedPreview({pool:h.pool,requestId:REQUEST,accountId:ACCOUNT}),/acknowledgment unknown/);
 assert.equal(h.queries.filter(x=>x.sql==='COMMIT').length,1);
 assert.equal(h.queries.filter(x=>x.sql==='ROLLBACK').length,0);
 assert(h.released[0] instanceof Error);
});
test('query failure releases tainted client and rolls back',async()=>{
 const h=fake({queryFails:true});
 await assert.rejects(collectScopedPagedPreview({pool:h.pool,requestId:REQUEST,accountId:ACCOUNT}),/forced PG/);
 assert(h.queries.some(x=>x.sql==='ROLLBACK'));assert(h.released[0] instanceof Error);
});
