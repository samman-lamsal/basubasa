'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),{EventEmitter}=require('node:events');
const d=require('../runner/src/safe-diagnostics.cjs');
const {PgAdapterCandidate}=require('../runner/src/postgres-adapter.cjs');
const {lifecycle}=require('../runner/src/lifecycle.cjs');
const {validateApproval}=require('../runner/src/successor-authorization.cjs');
const root=path.resolve(__dirname,'..');
test('modified executable sources parse without launching services',()=>{
 for(const rel of ['runner/src/postgres-adapter.cjs','runner/src/run-once-isolated.cjs','runner/integration-tests/session-capabilities.cjs','runner/integration-tests/http-jwt-create.cjs','runner/integration-tests/session-http.cjs'])new vm.Script(fs.readFileSync(path.join(root,rel),'utf8'),{filename:rel});
});
test('suite completion contract rejects partial or inconsistent success output',async()=>{
 const p=Object.create(PgAdapterCandidate.prototype);p.connectedDb=async()=>{};p.lab={socket:'unused',port:1};p.deps='unused';p.clone=null;
 for(const stdout of ['PASS: one\n','PASS: one\nTEST_ASSERTIONS_PASSED: 2\nPHASE2D17Q5C_NODE_SESSION_PG: PASS\n','PASS: one\nPASS: one\nTEST_ASSERTIONS_PASSED: 2\nPHASE2D17Q5C_NODE_SESSION_PG: PASS\n']){
  p.childProcess=async()=>({stdout});await assert.rejects(p.runSuite({dbName:'basubasa_q5g_abcdef1234567890',oid:1,suite:'session-capabilities.cjs'}));
 }
 p.childProcess=async()=>({stdout:'PASS: one\nTEST_ASSERTIONS_PASSED: 1\nPHASE2D17Q5C_NODE_SESSION_PG: PASS\n'});
 assert.equal((await p.runSuite({dbName:'basubasa_q5g_abcdef1234567890',oid:1,suite:'session-capabilities.cjs'})).passed,1);
});
test('diagnostics never serialize messages, stacks, SQL or parameters',()=>{
 const e=Object.assign(Error('synthetic-sensitive-marker'),{code:'42501',query:'synthetic-sensitive-marker',parameters:['synthetic-sensitive-marker']});
 const out=d.fromError(e,{stage:'REFRESH'});assert.equal(out.sqlstate,'42501');assert.equal(out.stage,'REFRESH');assert(!JSON.stringify(out).includes('synthetic-sensitive-marker'));
 assert.equal(d.parse('raw token\n'+d.PREFIX+'{broken').sqlstate,null);
 assert.equal(d.safe({stage:'arbitrary secret',sqlstate:'TOKEN',signal:'secret'}).stage,'UNKNOWN');
});
function childHarness(action){
 const p=Object.create(PgAdapterCandidate.prototype);
 p.spawnChild=()=>{const c=new EventEmitter();c.stdout=new EventEmitter();c.stderr=new EventEmitter();c.stdin=new EventEmitter();c.stdin.end=()=>{};c.kill=()=>setImmediate(()=>c.emit('close',null,'SIGKILL'));setImmediate(()=>action(c));return c;};return p;
}
test('child failure retains partial assertions and SQLSTATE, not raw stderr',async()=>{
 const p=childHarness(c=>{c.stdout.emit('data','PASS: first\n');c.stderr.emit('data','private marker\n'+d.PREFIX+JSON.stringify({stage:'REFRESH',sqlstate:'42703'})+'\n');c.emit('close',1,null);});
 await assert.rejects(p.childProcess('unused',[],{},null,500),e=>{assert.equal(e.safeDiagnostic.passed,1);assert.equal(e.safeDiagnostic.stage,'REFRESH');assert.equal(e.safeDiagnostic.sqlstate,'42703');assert(!String(e.stack).includes('private marker'));return true;});
});
for(const kind of ['TIMEOUT','OUTPUT_LIMIT','SPAWN','INPUT','SIGNAL'])test('child failure is bounded: '+kind,async()=>{
 const p=childHarness(c=>{if(kind==='OUTPUT_LIMIT')c.stderr.emit('data','x'.repeat(1048577));if(kind==='SPAWN'){c.emit('error',Error('secret'));c.emit('close',1,null);}if(kind==='INPUT')c.stdin.emit('error',Error('secret'));if(kind==='SIGNAL')c.emit('close',null,'SIGTERM');});
 await assert.rejects(p.childProcess('unused',[],{},null,kind==='TIMEOUT'?5:500),e=>{assert.equal(e.safeDiagnostic.cause,kind);return true;});
});
test('child success returns only stdout',async()=>{const p=childHarness(c=>{c.stdout.emit('data','ok');c.stderr.emit('data','discard');c.emit('close',0,null);});assert.deepEqual(await p.childProcess('unused',[],{},null,500),{stdout:'ok'});});
test('first suite failure is explicit even with empty completed suite list and cleanup runs',async()=>{
 let role=0,cleaned=0,ran=0;const io=new Proxy({createDb:async()=>({oid:100}),createRole:async({name})=>({name,oid:++role}),runSuite:async()=>{ran++;throw d.failure({stage:'REFRESH',passed:12,sqlstate:'42703'});},removeOwnedDb:async()=>{cleaned++;}}, {get:(o,k)=>o[k]|| (async()=>{})});
 const r=await lifecycle(io,{dbName:'basubasa_q5g_abcdef1234567890'});assert.equal(r.integration.length,0);assert.equal(r.suiteAttempts[0].status,'FAILED');assert.equal(r.suiteAttempts[0].passed,12);assert.equal(r.suiteAttempts[0].diagnostic.sqlstate,'42703');assert.equal(r.cleanup,'CLEAN');assert.equal(cleaned,1);assert.equal(ran,1);assert.equal(r.status,'NO_GO_DATABASE_EXECUTION');
});
const binding={manifestSha256:'a'.repeat(64),dependencyManifestSha256:'b'.repeat(64),catalogSha256:'c'.repeat(64),systemIdentifier:'synthetic',port:58055};
const approval=()=>({...binding,format:'BASUBASA_SUCCESSOR_AUTHORIZATION_V1',approved:true,scope:'ONE_DISPOSABLE_CLONE_ONLY',expiresAt:new Date(110000).toISOString()});
test('external authorization is bound, time limited and separately required',()=>{
 assert(validateApproval(approval(),binding,100000));assert.throws(()=>validateApproval(null,binding,100000));
 for(const k of Object.keys(binding))assert.throws(()=>validateApproval({...approval(),[k]:'wrong'},binding,100000));
 assert.throws(()=>validateApproval({...approval(),approved:false},binding,100000));assert.throws(()=>validateApproval(approval(),binding,120000));
});
test('unconverted gate is inert when closed and refuses incompatible global locking when opened',async()=>{
 const s=fs.readFileSync(path.join(root,'backend/services/commentV2CoordinationGate.js'),'utf8');
 for(const ready of [false,true]){const m={exports:{}};vm.runInNewContext(s,{module:m,require:()=>({IDENTITY_SCHEMA_READY:ready,IDENTITY_WRITERS_READY:ready})});let queries=0;
 const call=m.exports({query:async()=>{queries++;}});if(ready)await assert.rejects(call,e=>e.code==='WRITER_COORDINATION_NOT_READY');else await call;assert.equal(queries,0);}
});
test('SQL parsing fails closed before locking and does not swallow database errors',()=>{
 const s=fs.readFileSync(path.join(root,'runner/sql/session.sql'),'utf8');
 assert(s.includes("pg_catalog.jsonb_typeof(doc) IS DISTINCT FROM 'array'"));assert(s.includes("(doc->>0) IS DISTINCT FROM 'basubasa-session-v1'"));assert(!/WHEN\s+OTHERS/i.test(s));
 assert(s.indexOf('numeric_value_out_of_range')<s.indexOf('pg_advisory_xact_lock'));
 assert.match(s,/ELSIF op IN \('refresh','logout'\)[\s\S]*?deletion_requested_at,deactivated_at INTO a/);
});
test('successor entrypoint requires authorization before importing pg and has no staging dependency root',()=>{
 const s=fs.readFileSync(path.join(root,'runner/src/run-once-isolated.cjs'),'utf8');assert(s.indexOf('validateApproval(')<s.indexOf("requireApp('pg')"));assert(!s.includes('basubasa-staging/source'));assert(s.includes('suiteAttempts:result.suiteAttempts'));
});
