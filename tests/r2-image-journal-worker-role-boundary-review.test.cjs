'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createWorkerBoundImageJournal}=require('../review_proposals/r2ImageJournalRoleBoundary_REVIEW_ONLY.cjs');
const valid={effective_role:'basubasa_r2_image_worker',superuser:false,create_db:false,create_role:false,replication:false,bypass_rls:false};
function fixture(role=valid){
 const queries=[],releases=[];
 const workerPool={async connect(){return {async query(sql,args){queries.push({sql,args});if(sql.includes('pg_catalog.pg_roles'))return {rowCount:1,rows:[role]};return {rowCount:1,rows:[{attempt_id:'a',state:sql.includes("SET state='possibly_written'")?'possibly_written':'reserved'}]};},release(error){releases.push(error||null)}}}};
 return {workerPool,webPool:{async connect(){throw new Error('web used')}},queries,releases};
}
test('rejects missing and reused ordinary web pool',()=>{
 assert.throws(()=>createWorkerBoundImageJournal({}),/role not verified/);
 const f=fixture();assert.throws(()=>createWorkerBoundImageJournal({workerPool:f.workerPool,webPool:f.workerPool}),/role not verified/);
});
test('rejects arbitrary or forged expected worker roles',()=>{
 const f=fixture();assert.throws(()=>createWorkerBoundImageJournal({...f,expectedRole:'postgres'}),/role not verified/);
});
test('rejects web current_user before any journal insert',async()=>{
 const f=fixture({...valid,effective_role:'basubasa_web'});
 const b=createWorkerBoundImageJournal(f);
 await assert.rejects(b.journal.reserve({}),{code:'R2_IMAGE_WORKER_ROLE_REQUIRED'});
 assert.equal(f.queries.length,1);assert.equal(f.releases.length,1);assert.ok(f.releases[0] instanceof Error);
});
test('rejects elevated and bypassrls worker credentials',async()=>{
 for(const flag of ['superuser','create_db','create_role','replication','bypass_rls']){
  const f=fixture({...valid,[flag]:true});const b=createWorkerBoundImageJournal(f);
  await assert.rejects(b.pool.query('SELECT 1'),{code:'R2_IMAGE_WORKER_ROLE_REQUIRED'});
  assert.equal(f.queries.length,1);assert.equal(f.releases.length,1);
 }
});
test('refuses malformed/missing PostgreSQL role inspection result',async()=>{
 const f=fixture(valid);f.workerPool.connect=async()=>({async query(){return {rowCount:0,rows:[]}},release(e){f.releases.push(e)}});
 await assert.rejects(createWorkerBoundImageJournal(f).pool.connect(),{code:'R2_IMAGE_WORKER_ROLE_REQUIRED'});
 assert.equal(f.releases.length,1);
});
test('checks role before EACH journal operation, and releases each connection',async()=>{
 const f=fixture();const b=createWorkerBoundImageJournal(f);
 await b.journal.reserve({attemptId:'a',mediaId:'m',ownerAccountId:'o',kind:'images',key:'k',expectedBytes:1,expectedSha256:'h',contentType:'image/webp'});
 await b.journal.markPossiblyWritten('a');
 assert.equal(f.queries.length,4);
 assert.ok(f.queries[0].sql.includes('pg_catalog.pg_roles'));
 assert.ok(f.queries[2].sql.includes('pg_catalog.pg_roles'));
 assert.equal(f.releases.length,2);assert.ok(f.releases.every(v=>v===null));
});
test('rejects failed role probe and discards connection',async()=>{
 const f=fixture();f.workerPool.connect=async()=>({async query(){throw new Error('role query failed')},release(e){f.releases.push(e)}});
 await assert.rejects(createWorkerBoundImageJournal(f).pool.query('SELECT 1'),{code:'R2_IMAGE_WORKER_ROLE_REQUIRED'});
 assert.equal(f.releases.length,1);assert.ok(f.releases[0] instanceof Error);
});
test('rejects SQL errors and discards worker session',async()=>{
 const f=fixture();f.workerPool.connect=async()=>({async query(sql){if(sql.includes('pg_catalog.pg_roles'))return {rowCount:1,rows:[valid]};throw Error('query failed');},release(e){f.releases.push(e)}});
 await assert.rejects(createWorkerBoundImageJournal(f).pool.query('SELECT 1'),/query failed/);
 assert.equal(f.releases.length,1);assert.ok(f.releases[0] instanceof Error);
});
test('only returns database pool and journal adapter, not an activation flag',()=>{
 const b=createWorkerBoundImageJournal(fixture());
 assert.deepEqual(Object.keys(b).sort(),['journal','pool']);
 assert.equal(Object.isFrozen(b),true);
});
test('ordinary web route remains release-locked and this worker boundary is not mounted',()=>{
 const fs=require('node:fs');const path=require('node:path');
 const base=path.resolve(__dirname,'..');
 const code=fs.readFileSync(path.join(base,'backend/services/r2AttestedImageRouteReview.js'),'utf8');
 const route=fs.readFileSync(path.join(base,'backend/routes/media.js'),'utf8');
 assert.match(code,/const RELEASE_APPROVED_IN_SOURCE = false/);
 assert.doesNotMatch(route,/r2ImageJournalRoleBoundary_REVIEW_ONLY/);
});
