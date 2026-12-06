'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {loadWriter,operation,fault}=require('../tools/integrated-evidence-review-20261029/scanner-service-bindings.cjs');
const root=path.resolve(__dirname,'..');
function pins(kind){const rel='backend/services/'+(kind==='image'?'mediaSafetyWorker.js':'mediaSafetyVideoWorker.js');return {[rel]:crypto.createHash('sha256').update(fs.readFileSync(path.join(root,rel))).digest('hex')};}
const f={job:{media_id:'00000000-0000-4000-8000-000000000001',lease_expires_at:new Date()},media:{owner_account_id:'00000000-0000-4000-8000-000000000002',object_key:'synthetic',storage_provider:'r2',purpose:'post',size_bytes:128}};
for(const kind of ['image','video']){
 test(kind+' invokes pinned completion SQL and commits',async()=>{
  const queries=[];const scanner={query:async(sql,values)=>{queries.push({sql,values});return {rowCount:1};}};
  await operation(loadWriter(root,pins(kind),kind),kind,f,[])({scanner});
  assert.equal(queries[0].sql,'BEGIN');assert.equal(queries.at(-1).sql,'COMMIT');
  assert.match(queries[1].sql,/FOR SHARE OF m, a/);assert.ok(queries[1].values.includes(f.media.owner_account_id));
  assert.ok(queries[1].values.some(v=>typeof v==='string'&&v.includes('sexual/minors')));
 });
 test(kind+' preserves exact SQLSTATE and rolls back',async()=>{
  const queries=[];const scanner={query:async sql=>{queries.push(sql);if(sql.includes('UPDATE media_safety_jobs'))throw Object.assign(Error('fault'),{code:'23514'});return {rowCount:1};}};
  await assert.rejects(operation(loadWriter(root,pins(kind),kind),kind,f,[])({scanner}),{code:'23514'});
  assert.equal(queries.at(-1),'ROLLBACK');assert.ok(!queries.includes('COMMIT'));
 });
}
test('unrecognized kind and stale source pins fail closed',()=>{
 assert.throws(()=>loadWriter(root,{},'image'),/UNPINNED_SOURCE/);
 assert.throws(()=>loadWriter(root,{},'unknown'));
 assert.throws(()=>fault('unknown',f.job.media_id));
});
test('execution authorization remains closed',()=>{
 assert.throws(()=>require('../tools/integrated-evidence-review-20261029/execute.cjs').ownedConfig('unused'),/INDEPENDENT_AUTHORITY_NOT_PROVISIONED/);
});

for(const kind of ['image','video']){
 test(kind+' stale identity/lease cannot commit completion',async()=>{
  const sql=[];const scanner={query:async q=>{sql.push(q);return {rowCount:q.includes('UPDATE media_safety_jobs')?0:1};}};
  await assert.rejects(operation(loadWriter(root,pins(kind),kind),kind,f,[])({scanner}),e=>e.message===(kind==='image'?'JobLeaseLost':'VideoJobLeaseLost'));
  assert.equal(sql.at(-1),'ROLLBACK');assert.ok(!sql.includes('COMMIT'));
 });
 test(kind+' actual permission error remains 42501 and rolls back',async()=>{
  const sql=[];const scanner={query:async q=>{sql.push(q);if(q.includes('UPDATE media_safety_jobs'))throw Object.assign(Error('permission denied'),{code:'42501'});return {rowCount:1};}};
  await assert.rejects(operation(loadWriter(root,pins(kind),kind),kind,f,[])({scanner}),{code:'42501'});
  assert.equal(sql.at(-1),'ROLLBACK');assert.ok(!sql.includes('COMMIT'));
 });
}
