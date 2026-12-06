'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),Module=require('node:module');
const id='10000000-0000-4000-8000-000000000001';
const job={media_id:id,attempts:3,lease_expires_at:'2026-10-21T00:00:00Z'};
function load(kind,db){
 const filename=path.join(__dirname,'../backend/services',kind==='image'?'mediaSafetyWorker.js':'mediaSafetyVideoWorker.js');
 const m=new Module(filename,module);m.filename=filename;m.paths=Module._nodeModulePaths(path.dirname(filename));
 const original=m.require.bind(m);
 // The real scannerChildSafetyBoundary runs first (catalog proof of both child-safety triggers);
 // it is answered here so the per-test job SQL sequences stay exactly as recorded.
 const boundaryDb={query:(sql,params)=>sql.includes('FROM pg_trigger t')&&params===undefined?Promise.resolve({rowCount:1,rows:[{n:2}]}):db.query(sql,params)};
 m.require=name=>{
  if(name==='../db')return boundaryDb;
  if(name==='./openaiModeration')return {moderateImageBuffer(){throw Error('provider forbidden');}};
  if(name==='./mediaSafetyLeaseRecovery')return {recoverExpiredProcessingLeases:async()=>0};
  return original(name);
 };
 m._compile(fs.readFileSync(filename,'utf8')+`\nmodule.exports.claim=claimOne;module.exports.persist=${kind==='image'?'persistImageScan':'persistVideoScan'};`,filename);
 return m.exports;
}
function cleared(sql){
 for(const part of ['model_provider = NULL','model_version = NULL',"result_summary = '{}'::jsonb"])assert(sql.includes(part),part);
}
for(const kind of ['image','video']){
 test(`${kind}: private error fields and throwing accessors never reach persisted diagnostics`,async()=>{
  let accessorRead=false;
  const hostile={get code(){accessorRead=true;throw Error('private');},
   get name(){accessorRead=true;throw Error('private');},get message(){accessorRead=true;throw Error('private');}};
  for(const failure of [Object.assign(Error('PrivateMessageABC123'),{code:'PrivateCodeABC123',name:'PrivateNameABC123'}),
    Error('PrivateMessageABC123'),hostile,null]){
   const writes=[];
   const w=load(kind,{query:async(sql,params)=>{
    if(sql.includes('WITH picked'))return {rowCount:1,rows:[job]};
    if(sql.includes('SELECT m.id'))throw failure;
    writes.push({sql,params});return {rowCount:1,rows:[]};
   }});
   await assert.rejects(w.runOne(),error=>error===failure);
   assert.equal(writes.length,1);cleared(writes[0].sql);
   assert.equal(writes[0].params[3],'ScannerReadOrModelFailure');
   assert.equal(writes[0].params[2],'review');
   assert.equal(JSON.stringify(writes).includes('Private'),false);
  }
  assert.equal(accessorRead,false);
 });
 test(`${kind}: claiming a new attempt removes old approval evidence`,async()=>{
  let statement;const w=load(kind,{query:async sql=>{statement=sql;return {rowCount:1,rows:[job]};}});
  await w.claim();cleared(statement);assert(statement.includes('completed_at = NULL'));
  assert(statement.includes("status = 'processing'"));
 });
 test(`${kind}: failed and quota-deferred attempts remove old scan proof`,async()=>{
  for(const quota of [false,true]){
   const statements=[];
   const w=load(kind,{query:async(sql,params)=>{
    statements.push(sql);
    if(sql.includes('WITH picked'))return {rowCount:1,rows:[job]};
    if(sql.includes('SELECT m.id'))throw Object.assign(Error('SyntheticScanFailure'),{code:quota?'DailyModerationCapReached':'SyntheticScanFailure'});
    cleared(sql);assert(sql.includes("status = 'processing'"));assert(sql.includes('lease_expires_at'));
    assert.equal(params[0],job.media_id);assert.equal(params[1],job.lease_expires_at);
    return {rowCount:1,rows:[]};
   }});
   if(quota)await w.runOne();else await assert.rejects(w.runOne(),{code:'SyntheticScanFailure'});
   assert.equal(statements.length,3);assert(!statements.some(s=>s.includes('UPDATE media_assets')));
  }
 });
 test(`${kind}: expired completion refuses persistence without fabricating success`,async()=>{
  const w=load(kind,{query:async sql=>{
   assert.match(sql,/AND lease_expires_at > clock_timestamp\(\)/);
   assert.match(sql,/status = 'processing'/);return {rowCount:0};
  }});
  const media={owner_account_id:id,object_key:'fixture',storage_provider:'r2',purpose:'post',size_bytes:32};
  if(kind==='image')await assert.rejects(w.persist(job,media,{decision:'candidate_clear',flagged:false,categories:{},model:'fixture'},'a'.repeat(64)),/JobLeaseLost/);
  else{
   // persistVideoScan now requires the category evidence the review/delivery readers depend on.
   await assert.rejects(w.persist(job,media,{content_sha256:'a'.repeat(64)}),/VideoCategoryEvidenceRequired/);
   await assert.rejects(w.persist(job,media,{content_sha256:'a'.repeat(64),triggered_categories:[],flagged_frame_numbers:[]}),/VideoJobLeaseLost/);
  }
 });
}
