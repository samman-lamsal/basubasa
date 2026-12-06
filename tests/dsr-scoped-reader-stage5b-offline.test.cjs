'use strict';
const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const path=require('node:path');
const {readScopedDsrWithTicket,validateDatasets,READER_LOGIN}=require('../backend/services/dsrSnapshotTicketedReaderStage5b');
const {issueScopedDsrReadTicket,ISSUER_LOGIN}=require('../backend/services/dsrReadTicketIssuerStage5b');
const {CATEGORY_PLAN}=require('../backend/services/dsrAccountSnapshotV1');
const REQUEST='11111111-1111-4111-8111-111111111111';
const ACCOUNT='22222222-2222-4222-8222-222222222222';
const OTHER='33333333-3333-4333-8333-333333333333';
const TICKET=Buffer.alloc(32,9);
const ownerFields={account:'id',profile:'account_id',following:'follower_account_id',follow_requests_sent:'requester_account_id',blocked_accounts:'blocker_account_id',received_notifications:'recipient_account_id',uploaded_media:'owner_account_id',story_views_made:'viewer_account_id',user_reports:'reporter_account_id',illegal_reports_submitted:'reporter_account_id'};
function row(name,acct=ACCOUNT){const p=CATEGORY_PLAN[name];let r=Object.fromEntries(p.columns.map(c=>[c,null]));if(name!=='highlight_items')r[ownerFields[name]||'account_id']=acct;if('id' in r&&r.id===null)r.id=REQUEST;return r;}
function data(){return Object.fromEntries(Object.keys(CATEGORY_PLAN).map(x=>[x,x==='account'?[row(x)]:[]]));}
function fake({actor=READER_LOGIN,login=actor,issuer=false,body=null,loseCommit=false,badResult=false}={}){
  const calls=[],released=[];const client={async query(q,args){calls.push({q,args});
    if(q.startsWith('BEGIN')||q.startsWith('SET LOCAL')||q==='ROLLBACK')return {rowCount:null,rows:[]};
    if(q==='COMMIT'){if(loseCommit)throw Error('ack lost');return {rowCount:null,rows:[]}}
    if(q.startsWith('SELECT current_user'))return {rowCount:1,rows:[{current_role:actor,login_role:login}]};
    if(q.startsWith('SELECT public.basubasa_dsr_issue'))return {rowCount:1,rows:[{issued:!badResult}]};
    if(q.startsWith('SELECT public.basubasa_dsr_read'))return {rowCount:1,rows:[{snapshot:body||{requestId:REQUEST,accountId:ACCOUNT,coverage:'scoped_core_only_not_full',datasets:data()}}]};
    throw Error('unexpected SQL '+q)
  },release(err){released.push(err)}};return {pool:{async connect(){return client}},calls,released};
}
test('gateway never exports a full attestation',async()=>{
  const h=fake();const r=await readScopedDsrWithTicket({pool:h.pool,requestId:REQUEST,accountId:ACCOUNT,ticket:TICKET});
  assert.equal(r.ready,false);assert.equal(r.scopeComplete,false);assert.equal(r.snapshot.coverage,'scoped_core_only_not_full');
  assert.equal(Object.keys(r.snapshot.manifest).length,24);assert.deepEqual(JSON.parse(r.plaintext.toString()),r.snapshot);
  assert.equal(h.calls[0].q,'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ');
  assert.equal(h.calls.at(-1).q,'COMMIT');assert.deepEqual(h.released,[undefined]);
});
test('ticket query uses parameters only',async()=>{
  const h=fake();await readScopedDsrWithTicket({pool:h.pool,requestId:REQUEST,accountId:ACCOUNT,ticket:TICKET});
  const queries=h.calls.filter(c=>c.args);assert.equal(queries.length,1);
  assert.deepEqual(queries[0].args,[REQUEST,ACCOUNT,TICKET]);assert.ok(!queries[0].q.includes(ACCOUNT));
});
test('rejects missing or malformed ticket before connection',async()=>{
  let connects=0;let pool={connect(){connects++;throw Error('should not connect')}};
  for(let x of [null,'secret',Buffer.alloc(31),Buffer.alloc(33)])await assert.rejects(readScopedDsrWithTicket({pool,requestId:REQUEST,accountId:ACCOUNT,ticket:x}));
  assert.equal(connects,0);
});
test('rejects compromised reader identity before token query',async()=>{
  const h=fake({actor:'socialapp'});
  await assert.rejects(readScopedDsrWithTicket({pool:h.pool,requestId:REQUEST,accountId:ACCOUNT,ticket:TICKET}));
  assert.equal(h.calls.filter(c=>c.q.includes('basubasa_dsr_read_scoped_snapshot')).length,0);
  assert.ok(h.calls.some(c=>c.q==='ROLLBACK'));
});
test('rejects session_user role impersonation',async()=>{
  const h=fake({actor:READER_LOGIN,login:'socialapp'});
  await assert.rejects(readScopedDsrWithTicket({pool:h.pool,requestId:REQUEST,accountId:ACCOUNT,ticket:TICKET}));
  assert.equal(h.calls.filter(c=>c.q.includes('basubasa_dsr_read_scoped_snapshot')).length,0);
});
for(const [name,body] of [
 ['wrong account',{requestId:REQUEST,accountId:OTHER,coverage:'scoped_core_only_not_full',datasets:data()}],
 ['wrong request',{requestId:OTHER,accountId:ACCOUNT,coverage:'scoped_core_only_not_full',datasets:data()}],
 ['scope spoof',{requestId:REQUEST,accountId:ACCOUNT,coverage:'full',datasets:data()}],
 ['unexpected category',(()=>{const x=data();x.injected=[];return {requestId:REQUEST,accountId:ACCOUNT,coverage:'scoped_core_only_not_full',datasets:x}})()],
 ['missing category',(()=>{const x=data();delete x.posts;return {requestId:REQUEST,accountId:ACCOUNT,coverage:'scoped_core_only_not_full',datasets:x}})()],
 ['cross-account post',(()=>{const x=data();x.posts=[row('posts',OTHER)];return {requestId:REQUEST,accountId:ACCOUNT,coverage:'scoped_core_only_not_full',datasets:x}})()],
 ['field injection',(()=>{const x=data();x.posts=[{...row('posts'),password_hash:'oops'}];return {requestId:REQUEST,accountId:ACCOUNT,coverage:'scoped_core_only_not_full',datasets:x}})()],
 ['unowned highlight item',(()=>{const x=data();x.highlight_items=[row('highlight_items')];return {requestId:REQUEST,accountId:ACCOUNT,coverage:'scoped_core_only_not_full',datasets:x}})()],
 ['missing account',(()=>{const x=data();x.account=[];return {requestId:REQUEST,accountId:ACCOUNT,coverage:'scoped_core_only_not_full',datasets:x}})()],
])test('gateway fail closed: '+name,async()=>{
  const h=fake({body});await assert.rejects(readScopedDsrWithTicket({pool:h.pool,requestId:REQUEST,accountId:ACCOUNT,ticket:TICKET}));
  assert.ok(h.calls.some(c=>c.q==='ROLLBACK'));assert.ok(h.released[0] instanceof Error);
});
test('lost COMMIT acknowledgment discarded and not retried',async()=>{
  const h=fake({loseCommit:true});await assert.rejects(readScopedDsrWithTicket({pool:h.pool,requestId:REQUEST,accountId:ACCOUNT,ticket:TICKET}),/ack lost/);
  assert.equal(h.calls.filter(c=>c.q==='COMMIT').length,1);assert.equal(h.calls.filter(c=>c.q==='ROLLBACK').length,0);
  assert.ok(h.released[0] instanceof Error);
});
test('issuer uses dedicated login and cryptographically random 32 byte ticket',async()=>{
  const h=fake({actor:ISSUER_LOGIN,login:ISSUER_LOGIN});const r=await issueScopedDsrReadTicket({pool:h.pool,requestId:REQUEST,accountId:ACCOUNT});
  assert.ok(Buffer.isBuffer(r.ticket));assert.equal(r.ticket.length,32);
  assert.equal(h.calls.filter(x=>x.q.includes('basubasa_dsr_issue_scoped_read_ticket')).length,1);
  assert.equal(h.calls.at(-1).q,'COMMIT');assert.deepEqual(h.released,[undefined]);
  r.ticket.fill(0);
});
test('issuer rejects unauthorized role before issue call',async()=>{
  const h=fake({actor:'socialapp'});await assert.rejects(issueScopedDsrReadTicket({pool:h.pool,requestId:REQUEST,accountId:ACCOUNT}));
  assert.equal(h.calls.filter(x=>x.q.includes('basubasa_dsr_issue_scoped_read_ticket')).length,0);
});
test('issuer rejects false DB result and rolls back',async()=>{
  const h=fake({actor:ISSUER_LOGIN,login:ISSUER_LOGIN,badResult:true});
  await assert.rejects(issueScopedDsrReadTicket({pool:h.pool,requestId:REQUEST,accountId:ACCOUNT}));
  assert.ok(h.calls.some(c=>c.q==='ROLLBACK'));
});
test('issuer loss of COMMIT ack returns no ticket, never retries',async()=>{
  const h=fake({actor:ISSUER_LOGIN,login:ISSUER_LOGIN,loseCommit:true});
  await assert.rejects(issueScopedDsrReadTicket({pool:h.pool,requestId:REQUEST,accountId:ACCOUNT}));
  assert.equal(h.calls.filter(c=>c.q==='COMMIT').length,1);assert.equal(h.calls.filter(c=>c.q==='ROLLBACK').length,0);
  assert.ok(h.released[0] instanceof Error);
});
test('SQL contract keeps row tables hidden from reader and one-use ticket',()=>{
  const sql=fs.readFileSync(path.resolve(__dirname,'../backend/migrations/20261024_dsr_scoped_reader_ticket_GATE_REVIEW_ONLY.sql'),'utf8');
  assert.match(sql,/SECURITY DEFINER/g);assert.match(sql,/session_user <> 'basubasa_dsr_export_reader'/);
  assert.match(sql,/session_user <> 'basubasa_dsr_export_authority'/);
  assert.match(sql,/consumed_at IS NULL AND expires_at>clock_timestamp\(\)/);
  assert.match(sql,/FOR UPDATE/);assert.match(sql,/SET search_path=pg_catalog,pg_temp/);
  assert.match(sql,/has_any_column_privilege/);
  assert.doesNotMatch(sql,/GRANT\s+SELECT\s+ON\s+(?:TABLE\s+)?public\./i);
  assert.match(sql,/'scoped_core_only_not_full'/); // snapshot stays non-complete
  for(const p of Object.values(CATEGORY_PLAN))assert.ok(sql.includes('FROM public."'+p.table+'" t'));
});
