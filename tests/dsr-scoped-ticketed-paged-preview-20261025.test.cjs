'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const {CATEGORY_PLAN,READER_LOGIN}=require('../backend/services/dsrAccountSnapshotV1');
const {collectTicketedPagedPreview}=require('../backend/services/dsrScopedTicketedPagedPreview');
const A='11111111-1111-4111-8111-111111111111';
const B='22222222-2222-4222-8222-222222222222';
const R='33333333-3333-4333-8333-333333333333';
const T=Buffer.alloc(32,51);
const id=i=>'11111111-1111-4111-8111-'+String(i).padStart(12,'0');
function rowFor(name,i,owner=A){
  const row={};for(const c of CATEGORY_PLAN[name].columns) row[c]=null;
  const order=CATEGORY_PLAN[name].order.split(',').map(x=>x.trim());
  for(const f of order)row[f]=id(i);
  const owners={account:'id',following:'follower_account_id',follow_requests_sent:'requester_account_id',
    blocked_accounts:'blocker_account_id',received_notifications:'recipient_account_id',
    uploaded_media:'owner_account_id',story_views_made:'viewer_account_id',
    user_reports:'reporter_account_id',illegal_reports_submitted:'reporter_account_id'};
  const key=owners[name]||'account_id';
  row[key]=owner;
  if(name==='account')row.id=owner;
  if(name==='posts')row.content='synthetic '+i;
  return row;
}
function fake({posts=3001,badOwner=false,badEnvelope=false,badOrder=false,badRole=false,commitError=false,
               oversized=false,badMore=false}={}){
  const queries=[],releases=[];
  const pool={connect:async()=>({query:async(sql,params)=>{
    queries.push({sql,params});
    if(sql.startsWith('SELECT current_user'))return {rowCount:1,rows:[{current_role:badRole?'other_role':READER_LOGIN,login_role:READER_LOGIN}]};
    if(sql==='COMMIT'&&commitError)throw Error('ambiguous COMMIT');
    if(sql.includes('basubasa_dsr_read_scoped_page')){
      const [requestId,accountId,ticket,category,offset,size]=params;
      assert.equal(requestId,R);assert.equal(accountId,A);assert.strictEqual(ticket,T);
      assert.equal(size,250);
      let all=[];
      if(category==='account')all=[rowFor(category,1)];
      if(category==='posts')all=Array.from({length:posts},(_,i)=>rowFor(category,i+1));
      if(category==='posts' && badOwner && offset===0)all[0].account_id=B;
      if(category==='posts' && oversized && offset===0)all[0].content='a'.repeat(1024*1024);
      if(category==='posts' && badOrder && offset===250) all[250].id=id(1);
      let page=all.slice(offset,offset+size);
      return {rowCount:1,rows:[{page:{requestId:badEnvelope?B:R,accountId:A,
        coverage:'scoped_core_only_not_full',category,offset,rows:page,
        hasMore:badMore && category==='posts'&&offset===0 ? true:all.length>offset+size}}]};
    }
    return {rowCount:0,rows:[]};
  },release:err=>releases.push(err||null)})};
  return {pool,queries,releases};
}
test('all 24 categories remain pinned; helper cannot attest complete export',async()=>{
  assert.equal(Object.keys(CATEGORY_PLAN).length,24);
  const f=fake({posts:3001});
  const r=await collectTicketedPagedPreview({pool:f.pool,requestId:R,accountId:A,ticket:T});
  assert.equal(r.ready,false);assert.equal(r.scopeComplete,false);assert.equal(r.previewOnly,true);
  assert.equal(r.manifest.posts.rows,3001);
  assert.equal(r.totalRows,3002);
  assert.equal(Object.keys(r.manifest).length,24);
  assert.equal(f.releases.length,1);assert.equal(f.releases[0],null);
  assert.equal(f.queries.filter(x=>x.sql==='COMMIT').length,1);
  assert.equal(f.queries.filter(x=>x.sql.includes('basubasa_dsr_read_scoped_page')).length,36);
  for(const p of r.parts){assert.equal(crypto.createHash('sha256').update(p.plaintext).digest('hex'),p.sha256);
    assert(p.bytes<=1024*1024);}
  assert(f.queries.filter(x=>/\bSELECT\b.+\bFROM\b\s+public\./.test(x.sql)).length===0);
});
test('cross-account row fails closed and rolls back',async()=>{
  const f=fake({badOwner:true});
  await assert.rejects(collectTicketedPagedPreview({pool:f.pool,requestId:R,accountId:A,ticket:T}),/Cross-account/);
  assert(f.queries.some(x=>x.sql==='ROLLBACK'));assert(!f.queries.some(x=>x.sql==='COMMIT'));
});
test('gateway must bind request and account to same subject',async()=>{
  const f=fake({badEnvelope:true});
  await assert.rejects(collectTicketedPagedPreview({pool:f.pool,requestId:R,accountId:A,ticket:T}),/gateway page/);
});
test('reader role cannot be substituted',async()=>{
  const f=fake({badRole:true});
  await assert.rejects(collectTicketedPagedPreview({pool:f.pool,requestId:R,accountId:A,ticket:T}),/Dedicated DSR/);
});
test('nonmonotonic ordering fails closed',async()=>{
  const f=fake({badOrder:true});
  await assert.rejects(collectTicketedPagedPreview({pool:f.pool,requestId:R,accountId:A,ticket:T}),/Duplicate or unordered/);
});
test('oversized plaintext row fails closed',async()=>{
  const f=fake({oversized:true});
  await assert.rejects(collectTicketedPagedPreview({pool:f.pool,requestId:R,accountId:A,ticket:T}),/Oversized DSR row/);
});
test('invalid dedicated session ticket is rejected before DB access',async()=>{
  const f=fake();
  await assert.rejects(collectTicketedPagedPreview({pool:f.pool,requestId:R,accountId:A,ticket:Buffer.alloc(31)}),/Invalid ticketed/);
  assert.equal(f.queries.length,0);
});
test('uncertain commit disposes connection and never returns parts',async()=>{
  const f=fake({posts:0,commitError:true});
  await assert.rejects(collectTicketedPagedPreview({pool:f.pool,requestId:R,accountId:A,ticket:T}),/ambiguous COMMIT/);
  assert(f.releases[0] instanceof Error);
  assert.equal(f.queries.filter(x=>x.sql==='ROLLBACK').length,0);
});
test('gateway never accepts a purported full export',async()=>{
  const f=fake();
  const original=f.pool.connect;
  f.pool.connect=async()=>{const c=await original();const q=c.query;
    c.query=async(sql,params)=>{const r=await q(sql,params);
      if(sql.includes('basubasa_dsr_read_scoped_page'))r.rows[0].page.coverage='full_export_approved';
      return r;
    };return c;};
  await assert.rejects(collectTicketedPagedPreview({pool:f.pool,requestId:R,accountId:A,ticket:T}),/gateway page/);
});
test('inactive candidate SQL exposes only explicit 24 category selectors',()=>{
  const fs=require('node:fs');const path=require('node:path');
  const sql=fs.readFileSync(path.join(__dirname,'../proposals/DSR_TICKETED_PAGED_GATEWAY_REVIEW_ONLY.sql'),'utf8');
  assert.match(sql,/REVIEW-ONLY candidate/);
  assert.match(sql,/SECURITY DEFINER/);
  assert.match(sql,/current_setting\('transaction_isolation'\)/);
  assert.match(sql,/consuming_txid/);
  assert.match(sql,/session_user<>/);
  assert.doesNotMatch(sql,/SELECT\s+\*\s+FROM\s+public\."?(posts|accounts|comments)"?/i);
  for(const name of Object.keys(CATEGORY_PLAN))assert(sql.includes("WHEN '"+name+"'"));
  assert.equal((sql.match(/\bWHEN '[a-z_]+?' THEN v_sql/g)||[]).length,24);
});
