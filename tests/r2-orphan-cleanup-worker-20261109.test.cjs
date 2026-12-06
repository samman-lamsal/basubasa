'use strict';
// Round 8: offline fences of the R2 orphan cleanup worker (PG18 acceptance: media-pipeline.cjs Phase K).
// The pool double models only what the worker sends; it never stands in for the SQL eligibility rules.
const test=require('node:test'),assert=require('node:assert/strict');
const crypto=require('node:crypto');
const {runOrphanCleanup,WORKER_ROLE}=require('../backend/services/r2OrphanCleanupWorker');
const A='11111111-1111-4111-8111-111111111111',L='22222222-2222-4222-8222-222222222222';
const body=Buffer.from('orphan-bytes');const sha=crypto.createHash('sha256').update(body).digest('hex');

function poolDouble({plan={outcome:'ok',bucket:'images',key:'posts/images/'+A+'.webp',bytes:body.length,sha256:sha},role=WORKER_ROLE,failRevalidate=false,claim=[{attempt_id:A,lease_token:L}]}={}){
  const records=[];const log=[];
  const client={query:async(sql,args)=>{
    log.push(sql);
    if(/current_user/.test(sql))return {rows:[{role}]};
    if(/orphan_claim_v1/.test(sql))return {rows:claim};
    if(/orphan_revalidate_v1/.test(sql)){if(failRevalidate)throw Object.assign(Error('db down'),{code:'08006'});return {rows:[{r:plan}]};}
    if(/orphan_record_v1/.test(sql)){records.push(args[2]);return {rows:[{ok:true}]};}
    return {rows:[]};
  },release(){}};
  return {pool:{connect:async()=>client},records,log};
}
function store({present=true,bytes=body,etag='"e1"',stillThere=false,deleteFails=false}={}){
  const calls=[];let exists=present;
  const nf=()=>Object.assign(Error('nf'),{name:'NotFound'});
  return {calls,storage:{
    headObject:async()=>{calls.push('head');if(!exists)throw nf();return {ContentLength:bytes.length,ETag:etag};},
    getObject:async({ifMatch})=>{calls.push('get:'+ifMatch);if(!exists)throw nf();return {ContentLength:bytes.length,ETag:etag,Body:(async function*(){yield new Uint8Array(bytes);})()};},
    deleteObject:async({ifMatch})=>{calls.push('delete:'+ifMatch);if(deleteFails)throw Error('500');if(!stillThere)exists=false;},
  }};
}

test('dependencies are required before any connection',async()=>{
  await assert.rejects(runOrphanCleanup({pool:null,storage:store().storage}),e=>e.code==='R2_ORPHAN_DEPENDENCIES_REQUIRED');
  await assert.rejects(runOrphanCleanup({pool:{connect:async()=>{throw Error('MUST_NOT_CONNECT');}},storage:{headObject(){}}}),e=>e.code==='R2_ORPHAN_DEPENDENCIES_REQUIRED');
});
test('worker runs under SET LOCAL ROLE and refuses a wrong role without storage I/O',async()=>{
  const d=poolDouble({role:'socialapp'});const s=store();
  await assert.rejects(runOrphanCleanup({pool:d.pool,storage:s.storage}),e=>e.code==='R2_ORPHAN_WORKER_ROLE_REQUIRED');
  assert.ok(d.log.some(q=>q==='SET LOCAL ROLE '+WORKER_ROLE));assert.deepEqual(s.calls,[]);
});
test('exact bytes: conditional get, conditional delete, confirming head, recorded deleted',async()=>{
  const d=poolDouble();const s=store();const r=await runOrphanCleanup({pool:d.pool,storage:s.storage});
  assert.deepEqual(r.results.map(x=>x.outcome),['deleted']);assert.deepEqual(d.records,['deleted']);
  assert.deepEqual(s.calls,['head','get:"e1"','delete:"e1"','head']);
});
test('digest mismatch is blocked and never deleted',async()=>{
  const d=poolDouble();const s=store({bytes:Buffer.from('other-bytes!')});
  await runOrphanCleanup({pool:d.pool,storage:s.storage});
  assert.deepEqual(d.records,['blocked_digest_mismatch']);assert.ok(!s.calls.some(c=>c.startsWith('delete')));
});
test('size change is blocked as object changed',async()=>{
  const d=poolDouble();const s=store({bytes:Buffer.from('x')});
  await runOrphanCleanup({pool:d.pool,storage:s.storage});
  assert.deepEqual(d.records,['blocked_object_changed']);assert.ok(!s.calls.some(c=>c.startsWith('delete')));
});
test('missing object is recorded absent',async()=>{
  const d=poolDouble();const s=store({present:false});await runOrphanCleanup({pool:d.pool,storage:s.storage});
  assert.deepEqual(d.records,['absent']);
});
test('revalidation database failure deletes nothing and records nothing',async()=>{
  const d=poolDouble({failRevalidate:true});const s=store();const r=await runOrphanCleanup({pool:d.pool,storage:s.storage});
  assert.equal(r.results[0].outcome,'error');assert.deepEqual(s.calls,[]);assert.deepEqual(d.records,[]);
});
test('revalidation not eligible (attached, held or lease lost) performs no storage I/O',async()=>{
  for(const outcome of ['not_eligible','lease_lost']){
    const d=poolDouble({plan:{outcome}});const s=store();const r=await runOrphanCleanup({pool:d.pool,storage:s.storage});
    assert.equal(r.results[0].outcome,outcome);assert.deepEqual(s.calls,[]);}
});
test('invalid planned identity is refused before storage I/O',async()=>{
  for(const plan of [{outcome:'ok',bucket:'avatars',key:'k',bytes:1,sha256:sha},{outcome:'ok',bucket:'images',key:'k',bytes:0,sha256:sha},{outcome:'ok',bucket:'images',key:'k',bytes:1,sha256:'zz'}]){
    const d=poolDouble({plan});const s=store();const r=await runOrphanCleanup({pool:d.pool,storage:s.storage});
    assert.equal(r.results[0].outcome,'error');assert.deepEqual(s.calls,[]);}
});
test('delete failure or object still present is recorded retry',async()=>{
  for(const opt of [{deleteFails:true},{stillThere:true}]){
    const d=poolDouble();const s=store(opt);await runOrphanCleanup({pool:d.pool,storage:s.storage});
    assert.deepEqual(d.records,['retry']);}
});
test('malformed claim rows are refused',async()=>{
  const d=poolDouble({claim:[{attempt_id:'x',lease_token:L}]});
  await assert.rejects(runOrphanCleanup({pool:d.pool,storage:store().storage}),e=>e.code==='R2_ORPHAN_CLAIM_INVALID');
});
