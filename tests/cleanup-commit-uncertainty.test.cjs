'use strict';
// Offline dependency-injected tests. No DB connection or object deletion.
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const backend=path.resolve(__dirname,'../backend');
const id='00000001-0000-4000-8000-000000000001';
function load(relative,deps,env={}){
  const m={exports:{}};
  vm.runInNewContext(fs.readFileSync(path.join(backend,relative),'utf8'),{
    module:m,require:name=>{if(!(name in deps))throw Error('Unexpected dependency '+name);return deps[name]},
    console:{log(){},error(){}},process:{argv:['node','worker','--execute'],env},Buffer
  },{filename:relative});
  return m.exports;
}
function worker(which,{commitFails=false,rollbackFails=false,ownerFails=false,storageFails=false}={}){
 const calls=[],released=[],state={removed:0};
 const media={id,storage_provider:'r2',object_key:'pictures/test.webp',media_type:'image',mime_type:'image/webp',size_bytes:128,deleted_at:which==='tombstone'?null:new Date('2026-01-01'),status:'ready'};
 const queue={state:which==='tombstone'?'candidate':'tombstoned',due:true,storage_provider_snapshot:'r2',object_key_snapshot:'pictures/test.webp',media_type_snapshot:'image',mime_type_snapshot:'image/webp',size_bytes_snapshot:128,next_retry_at:null,attempt_count:0};
 const client={async query(sql){calls.push(sql);
   if(sql==='ROLLBACK'&&rollbackFails)throw Error('rollback-unavailable');
   if(sql==='COMMIT'&&commitFails)throw Error('commit-unavailable');
   if(sql.includes('FROM media_assets')&&sql.includes('FOR UPDATE'))return {rowCount:1,rows:[media]};
   if(sql.includes('FROM basubasa_media_cleanup_queue')&&sql.includes('FOR UPDATE'))return {rowCount:1,rows:[queue]};
   if(sql.includes('AS old_enough'))return {rowCount:1,rows:[{old_enough:true,object_references:1}]};
   if(sql.includes('AS object_owners'))return {rowCount:1,rows:[{object_owners:1}]};
   if(sql.includes('UPDATE'))return {rowCount:1,rows:[{id,media_id:id}]};
   if(sql==='BEGIN'||sql==='ROLLBACK'||sql==='COMMIT'||sql.startsWith('SET LOCAL'))return {rowCount:0,rows:[]};
   throw Error('Unhandled SQL: '+sql.slice(0,90));
 },release:error=>released.push(error)};
 const deps={
   dotenv:{config(){}},'../db':{connect:async()=>client},
   '../services/mediaWriterCoordination':async()=>{if(ownerFails)throw Error('owner-unavailable');return ()=>{}},
   '../services/identitySchemaReadiness':{IDENTITY_SCHEMA_READY:false,IDENTITY_WRITERS_READY:false},
   '../services/mediaCleanupStorage':{validateCleanupTarget:()=>({provider:'r2',key:'pictures/test.webp',sizeBytes:128})},
   '../services/mediaCleanupObjectRemover':{removeStoredObject:async()=>{state.removed++;if(storageFails)throw Error('storage-unavailable');return 'REMOVED'}},
   'node:assert/strict':assert
 };
 const mod=load(which==='tombstone'?'scripts/mediaCleanupTombstone.js':'scripts/mediaCleanupDeleteWorker.js',deps,{
  BASUBASA_MEDIA_CLEANUP_TOMBSTONE_ENABLED:'1',BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE:'1'
 });
 return {run:()=>which==='tombstone'?mod.processCandidate(id):mod.processOne(id),calls,released,state};
}
for(const which of ['tombstone','delete']){
 test(which+' worker: COMMIT ambiguity discards pooled connection, preserving original error',async()=>{
   const w=worker(which,{commitFails:true});
   await assert.rejects(w.run(),/commit-unavailable/);
   assert.equal(w.calls.filter(x=>x==='COMMIT').length,1);
   assert.equal(w.calls.at(-1),'ROLLBACK');
   assert.equal(w.released[0].message,'commit-unavailable');
   assert.equal(w.state.removed,which==='delete'?1:0);
 });
 test(which+' worker: original owner-discovery error survives failed rollback',async()=>{
   const w=worker(which,{ownerFails:true,rollbackFails:true});
   await assert.rejects(w.run(),/owner-unavailable/);
   assert.equal(w.calls.at(-1),'ROLLBACK');
   assert.equal(w.released[0].message,'rollback-unavailable');
   assert.equal(w.state.removed,0);
 });

}
