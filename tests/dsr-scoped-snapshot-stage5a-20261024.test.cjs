'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {collectScopedAccountSnapshot,READER_LOGIN,CATEGORY_PLAN,sqlFor,MAX_ROWS} = require('../backend/services/dsrAccountSnapshotV1');
const ID='11111111-1111-4111-8111-111111111111';
const ACCOUNT='22222222-2222-4222-8222-222222222222';
const OTHER='33333333-3333-4333-8333-333333333333';
const ownerKeys={account:'id',profile:'account_id',following:'follower_account_id',follow_requests_sent:'requester_account_id',blocked_accounts:'blocker_account_id',received_notifications:'recipient_account_id',uploaded_media:'owner_account_id',story_views_made:'viewer_account_id',user_reports:'reporter_account_id',illegal_reports_submitted:'reporter_account_id'};
function rowOf(name,owner=ACCOUNT) {
  const p=CATEGORY_PLAN[name]; const row=Object.fromEntries(p.columns.map(c=>[c, null]));
  if(name!=='highlight_items') row[ownerKeys[name] || 'account_id']=owner;
  if('id' in row && row.id===null)row.id=ID;
  if(name==='account')row.id=owner;
  if(name==='highlight_items'){row.highlight_id=ID;row.story_id=ID;}
  return row;
}
function makeHarness({override={},rowCategory=null,rowOwner=ACCOUNT,extraKey=null,loseCommit=false}={}) {
  const trace=[]; const release=[];
  const client={
    async query(query,args) {
      trace.push({query,args});
      if(query==='BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY' || query.startsWith('SET LOCAL') || query==='ROLLBACK')return {rowCount:null,rows:[]};
      if(query==='COMMIT'){if(loseCommit)throw new Error('ack missing');return {rowCount:null,rows:[]};}
      if(query.startsWith('SELECT current_user'))return {rowCount:1,rows:[{current_role:override.role||READER_LOGIN,login_role:override.login||READER_LOGIN,read_only:override.readOnly||'on'}]};
      if(query.startsWith('SELECT id,account_id,request_type,status')) {
        const r={id:override.requestId||ID,account_id:override.accountId||ACCOUNT,request_type:override.requestType||'access',status:override.status||'processing'};
        return {rowCount:1,rows:[r]};
      }
      if(query.startsWith('SELECT ')){
        const [name]=Object.entries(CATEGORY_PLAN).find(([,p])=>query.includes('FROM public."'+p.table+'" t'))||[];
        if(!name)throw new Error('unknown query '+query);
        const rows = name==='account' ? [rowOf(name,ACCOUNT)] : name===rowCategory ? [rowOf(name,rowOwner)] : [];
        if(name===rowCategory && extraKey)rows[0][extraKey]=true;
        return {rowCount:override.overLimit===name?MAX_ROWS+1:rows.length,rows};
      }
      throw new Error('unknown sql '+query);
    },
    release(err){release.push(err)}
  };
  return {pool:{async connect(){return client}}, trace,release};
}
async function run(opts) {
  const h=makeHarness(opts);
  return {h,result:await collectScopedAccountSnapshot({pool:h.pool,requestId:ID,accountId:ACCOUNT})};
}
test('24 bounded declared dataset categories',()=>assert.equal(Object.keys(CATEGORY_PLAN).length,24));
test('all projections are explicit and limited',()=>{
  for (const p of Object.values(CATEGORY_PLAN)){
    const q=sqlFor(p);
    assert.ok(q.includes(`LIMIT ${MAX_ROWS+1}`));
    assert.ok(q.includes('WHERE '));
    assert.doesNotMatch(q,/SELECT \*|password_hash|refresh_token_hash|token_hash|storage_provider|object_key|encrypted_payload/i);
  }
});
test('only owned highlight items can be selected via JOIN-style EXISTS',()=>{
  assert.match(sqlFor(CATEGORY_PLAN.highlight_items),/EXISTS \(SELECT 1 FROM public.story_highlights h WHERE h.id=t.highlight_id AND h.account_id=\$1::uuid\)/);
});
test('requires valid UUID and pool before connect',async()=>{
  const h=makeHarness(); await assert.rejects(collectScopedAccountSnapshot({pool:h.pool,requestId:'hello',accountId:ACCOUNT}));assert.equal(h.trace.length,0);
});
test('all categories queried in one read-only repeatable-read transaction',async()=>{
  const {h,result}=await run();
  assert.equal(result.ready,false);assert.equal(result.scopeComplete,false);assert.equal(result.snapshot.coverage,'scoped_core_only_not_full');
  assert.equal(result.snapshot.manifest.account.rows,1);
  assert.equal(h.trace.filter(x=>x.query.startsWith('SELECT ') && x.query.includes(' t WHERE ')).length,24);
  assert.equal(h.trace[0].query,'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
  assert.equal(h.trace.at(-1).query,'COMMIT');assert.deepEqual(h.release,[undefined]);
});
test('no caller-supplied SQL or account ID concatenation',async()=>{
  const {h}=await run(); for(const x of h.trace.filter(x=>x.query.includes(' t WHERE '))){assert.deepEqual(x.args,[ACCOUNT]);assert.ok(!x.query.includes(ACCOUNT))}
});
test('manifest SHA reflects the exact serialized rows',async()=>{
  const {result}=await run({rowCategory:'posts'});
  assert.equal(result.snapshot.manifest.posts.rows,1);
  assert.match(result.snapshot.manifest.posts.sha256,/^[a-f0-9]{64}$/);
  assert.deepEqual(JSON.parse(result.plaintext.toString()),result.snapshot);
});
test('empty datasets are recorded explicitly and never called full',async()=>{
  const {result}=await run();assert.equal(Object.keys(result.snapshot.datasets).length,24);
  for(const k of Object.keys(result.snapshot.datasets)){if(k==='account')continue;assert.deepEqual(result.snapshot.datasets[k],[]);assert.equal(result.snapshot.manifest[k].rows,0)}
});
for(const options of [
 {name:'role mismatch',opts:{override:{role:'socialapp'}}},
 {name:'login mismatch',opts:{override:{login:'socialapp'}}},
 {name:'read write transaction',opts:{override:{readOnly:'off'}}},
 {name:'wrong request identity',opts:{override:{requestId:OTHER}}},
 {name:'wrong account identity',opts:{override:{accountId:OTHER}}},
 {name:'wrong request type',opts:{override:{requestType:'erasure'}}},
 {name:'pending request',opts:{override:{status:'pending'}}},
 {name:'completed request',opts:{override:{status:'completed'}}},
 {name:'cross-account profile row',opts:{rowCategory:'profile',rowOwner:OTHER}},
 {name:'cross-account post row',opts:{rowCategory:'posts',rowOwner:OTHER}},
 {name:'cross-account notification row',opts:{rowCategory:'received_notifications',rowOwner:OTHER}},
 {name:'unexpected extra field',opts:{rowCategory:'posts',extraKey:'password_hash'}},
 {name:'bounded dataset exceeded',opts:{override:{overLimit:'posts'}}},
]) {
  test(options.name+' rolls back and discards client',async()=>{
    const h=makeHarness(options.opts);
    await assert.rejects(collectScopedAccountSnapshot({pool:h.pool,requestId:ID,accountId:ACCOUNT}));
    assert.ok(h.trace.some(x=>x.query==='ROLLBACK'));
    assert.ok(h.release[0] instanceof Error);
  });
}
test('COMMIT acknowledgment loss never attempts rollback/retry',async()=>{
  const h=makeHarness({loseCommit:true});
  await assert.rejects(collectScopedAccountSnapshot({pool:h.pool,requestId:ID,accountId:ACCOUNT}),/ack missing/);
  assert.equal(h.trace.filter(x=>x.query==='COMMIT').length,1);
  assert.equal(h.trace.filter(x=>x.query==='ROLLBACK').length,0);
  assert.ok(h.release[0] instanceof Error);
});
test('untrusted role can never obtain snapshot data',async()=>{
  const h=makeHarness({override:{role:'socialapp'}});
  await assert.rejects(collectScopedAccountSnapshot({pool:h.pool,requestId:ID,accountId:ACCOUNT}));
  assert.equal(h.trace.filter(x=>x.query.includes(' FROM public."posts"')).length,0);
});
test('exports do not contain plaintext secret columns',async()=>{
  const {result}=await run({rowCategory:'account'}); const txt=result.plaintext.toString();
  for(const forbidden of ['password_hash','refresh_token_hash','token_hash','access_token','object_key'])assert.ok(!txt.includes(forbidden));
});
