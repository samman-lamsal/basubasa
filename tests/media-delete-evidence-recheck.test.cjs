'use strict';
// Executable offline tests: no database, network, filesystem or storage I/O.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.resolve(__dirname,'../backend/scripts/mediaCleanupDeleteWorker.js'),'utf8');
const uuid = '00000000-0000-4000-8000-000000000123';
const evidence = ['copyright_evidence','audio_evidence','story_report_evidence'];
function setup(flags={},options={}) {
 const queries=[];let io=0;const released=[];
 const media={id:uuid,storage_provider:'r2',object_key:'test/asset.webp',media_type:'image',mime_type:'image/webp',size_bytes:42,deleted_at:new Date('2026-01-01')};
 const queue={state:'tombstoned',attempt_count:0,storage_provider_snapshot:'r2',object_key_snapshot:'test/asset.webp',media_type_snapshot:'image',mime_type_snapshot:'image/webp',size_bytes_snapshot:42,next_retry_at:null};
 const client={async query(sql){queries.push(sql);
   if(sql.includes('FROM media_assets') && sql.includes('FOR UPDATE'))return {rowCount:1,rows:[media]};
   if(sql.includes('FROM basubasa_media_cleanup_queue') && sql.includes('FOR UPDATE'))return {rowCount:1,rows:[queue]};
   if(sql.includes('AS object_owners')) return {rowCount:1,rows:[{object_owners:1,...flags}]};
   if(sql.includes('UPDATE basubasa_media_cleanup_queue'))return {rowCount:1,rows:[{media_id:uuid}]};
   if(['BEGIN','ROLLBACK','COMMIT'].includes(sql)||sql.startsWith('SET LOCAL'))return {rowCount:0,rows:[]};
   throw Error('Unexpected query: '+sql.slice(0,120));
 },release:error=>released.push(error)};
 const mod={exports:{}};
 const deps={'dotenv':{config(){}},'../db':{connect:async()=>client},
 '../services/mediaWriterCoordination':async()=>()=>{},
 '../services/identitySchemaReadiness':{IDENTITY_SCHEMA_READY:!!options.schemaReady,IDENTITY_WRITERS_READY:!!options.writersReady},
 '../services/mediaCleanupStorage':{validateCleanupTarget:()=>({provider:'r2',key:'test/asset.webp',sizeBytes:42})},
 '../services/mediaCleanupObjectRemover':{removeStoredObject:async()=>{io++;return 'REMOVED'}},
 'node:assert/strict':assert};
 vm.runInNewContext(source,{module:mod,require(name){if(!(name in deps))throw Error('unexpected import: '+name);return deps[name]},process:{argv:['node','worker','--execute'],env:{}},console:{log(){},error(){}},Buffer,Date},{filename:'mediaCleanupDeleteWorker.js'});
 return {run:()=>mod.exports.processOne(uuid),get io(){return io},queries,released};
}
for(const name of evidence){
 test('physical media deletion refuses '+name+' even after tombstone',async()=>{
   const ctx=setup({[name]:true});
   assert.equal(await ctx.run(),'PROTECTED');
   assert.equal(ctx.io,0);
   assert.equal(ctx.queries.filter(q=>q==='COMMIT').length,0);
   assert.equal(ctx.queries.at(-1),'ROLLBACK');
   assert.equal(ctx.released.length,1);
   assert.equal(ctx.released[0],undefined);
 });
}
test('all evidence probes are present in same DB consistency check before removal',()=>{
 const ctx=setup();
 const sql=source.match(/const safe = await client\.query\(`([\s\S]*?)`/)[1];
 assert.match(sql,/AS active_hold/);
 assert.match(sql,/FROM public\.basubasa_copyright_cases c/);
 assert.match(sql,/c\.secondary_media_id = m\.id/);
 assert.match(sql,/FROM public\.basubasa_reel_audio_cases c/);
 assert.match(sql,/c\.muted_video_media_id = m\.id/);
 assert.match(sql,/FROM public\.basubasa_story_reports r/);
 assert.match(sql,/s\.id = r\.story_id AND s\.media_id = m\.id/);
 assert.ok(ctx);
});
test('legacy no-evidence path preserved; gate still prevents coordinated rollout',async()=>{
 const legacy=setup();
 assert.equal(await legacy.run(),'COMPLETE_REMOVED');
 assert.equal(legacy.io,1);
 const gated=setup({}, {writersReady:true});
 assert.equal(await gated.run(),'DEFERRED_PHYSICAL_DELETE_TRANSACTION_BOUNDARY');
 assert.equal(gated.io,0);
});
test('media safety errors fail closed',async()=>{
 const ctx=setup({copyright_evidence:true,audio_evidence:true,story_report_evidence:true});
 assert.equal(await ctx.run(),'PROTECTED');
 assert.equal(ctx.io,0);
});
