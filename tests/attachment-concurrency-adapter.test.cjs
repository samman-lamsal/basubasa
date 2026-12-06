'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {setupSQL,resetAndProof}=require('../tools/attachment-concurrency-fixture.cjs');
const {validateApproval,runApproved}=require('../tools/attachment-concurrency-adapter.cjs');
const database='basubasa_q5g_0123456789abcdef',now=1800000000000;
const expected={database,databaseOid:'12345',systemIdentifier:'7697476105052769041',candidateSha256:'a'.repeat(64),catalogSha256:'b'.repeat(64),dependencyManifestSha256:'c'.repeat(64)};
const approval={...expected,approved:true,scope:'FRESH_CLONE_ATTACHMENT_CONCURRENCY',expiresAt:now+1000};
test('approval binds source, catalog, dependencies and exact disposable clone',()=>{
 assert.doesNotThrow(()=>validateApproval(approval,expected,now));
 for(const field of Object.keys(expected))assert.throws(()=>validateApproval({...approval,[field]:'wrong'},expected,now));
});
test('no authorization, expired authorization or excessive validity is refused',()=>{
 for(const patch of [{approved:false},{scope:'ANY_DATABASE'},{expiresAt:now},{expiresAt:now+3600001}])assert.throws(()=>validateApproval({...approval,...patch},expected,now));
});
test('rejected authorization performs zero database calls',async()=>{
 let calls=0;const c={query:async()=>{calls++;}};
 await assert.rejects(runApproved({a:c,b:c,observer:c,approval:{},expected}),/INDEPENDENT_APPROVAL_REQUIRED/);assert.equal(calls,0);
});
test('wrong actual clone identity refuses before approval consumption',async()=>{
 let consumed=false;const c={query:async()=>({rows:[{db:'socialapp_test'}]})};
 await assert.rejects(runApproved({a:c,b:c,observer:c,approval:{...approval,expiresAt:Date.now()+10000},expected,consumeApproval:async()=>{consumed=true;return true;}}),/ACTUAL_CLONE_IDENTITY_MISMATCH/);assert.equal(consumed,false);
});
test('fixture setup reuses exact pinned helper and commits only its setup prefix',()=>{
 const bytes=fs.readFileSync(path.join(__dirname,'../review_proposals/attachment_session_authorization_acceptance_CLONE_ONLY.sql'));
 const sql=setupSQL(bytes,database,database+'_guard');
 assert.match(sql,/COMMIT;\s*$/);assert.match(sql,/SECURITY DEFINER/);assert.doesNotMatch(sql,/CREATE ROLE|CREATE FUNCTION pg_temp|PASS:|__GUARD_OWNER__/);
 assert.throws(()=>setupSQL(Buffer.concat([bytes,Buffer.from(' ')]),database,database+'_guard'),/SOURCE_PIN_MISMATCH/);
 assert.throws(()=>setupSQL(bytes,'socialapp_test',database+'_guard'),/TARGET_BINDING_FAILED/);
});
function fixtureClient(fail){const calls=[];return {calls,async query(sql,args){calls.push({sql,args});if(fail)fail(sql);return {rowCount:1,rows:[{body:'synthetic',signature:'a'.repeat(64),payloadSha256:'b'.repeat(64)}]};}};}
test('normal reset locks account before bounded synthetic mutations and commits proof',async()=>{
 const c=fixtureClient();await resetAndProof(c,'revocation_wins');
 const sql=c.calls.map(x=>x.sql);assert.ok(sql.findIndex(x=>x.includes('pg_advisory_xact_lock'))<sql.findIndex(x=>x.startsWith('UPDATE public.accounts')));
 assert.ok(sql.findIndex(x=>x.startsWith('UPDATE public.accounts'))<sql.findIndex(x=>x.startsWith('UPDATE public.sessions')));
 assert.match(sql.find(x=>x.startsWith('UPDATE public.accounts')),/SYNTHETIC_UNUSABLE/);assert.equal(sql.at(-1),'COMMIT');
});
test('post-revocation fresh proof never clears revocation or consumed nonces',async()=>{
 const c=fixtureClient();await resetAndProof(c,'fresh_proof_preserve_revocation');
 assert.doesNotMatch(c.calls.map(x=>x.sql).join('\n'),/UPDATE |DELETE |INSERT /);
 assert.match(c.calls.map(x=>x.sql).join('\n'),/gen_random_uuid\(\)/);
});
test('missing synthetic fixture fails closed and rolls back',async()=>{
 const calls=[];const c={async query(sql){calls.push(sql);return {rowCount:0,rows:[]};}};
 await assert.rejects(resetAndProof(c,'revocation_wins'),/FIXTURE_TRANSACTION_FAILED/);assert.equal(calls.at(-1),'ROLLBACK');assert.ok(!calls.includes('COMMIT'));
});
test('uncertain commit fails rather than retrying or exposing database diagnostics',async()=>{
 const c=fixtureClient(sql=>{if(sql==='COMMIT')throw Object.assign(Error('secret proof and SQL'),{code:'08006'});});
 await assert.rejects(resetAndProof(c,'revocation_wins'),e=>e.message==='FIXTURE_TRANSACTION_FAILED'&&e.code==='08006'&&!e.cause);
 assert.equal(c.calls.filter(x=>x.sql==='COMMIT').length,1);assert.equal(c.calls.at(-1).sql,'ROLLBACK');
});
test('unrecognized fixture case does not execute SQL',async()=>{const c=fixtureClient();await assert.rejects(resetAndProof(c,'unknown'),/UNKNOWN_CONCURRENCY_CASE/);assert.equal(c.calls.length,0);});
