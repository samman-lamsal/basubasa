'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
function fixture({fail,rollbackFail=false,releaseFail=false,found=true}={}){
 const original=Error('original'),rollback=Error('rollback'),calls=[],released=[];let removals=0;
 const client={async query(sql){calls.push(sql);if(sql===fail)throw original;if(sql==='ROLLBACK'&&rollbackFail)throw rollback;
  if(sql.includes('SELECT * FROM basubasa_account_media_delete_jobs'))return {rowCount:found?1:0,rows:found?[{media_id:'synthetic',storage_provider:'r2',object_key:'synthetic',attempt_count:0}]:[]};
  if(sql.includes('COUNT(*)'))return {rows:[{n:0}],rowCount:1};
  return {rows:[],rowCount:1};},release(e){released.push(e);if(releaseFail)throw Error('release');}};
 const deps={dotenv:{config(){}},'../db':{connect:async()=>client},'../services/mediaCleanupStorage':{validateCleanupTarget(){}},
  '../services/mediaCleanupObjectRemover':{async removeStoredObject(){removals++;return 'SYNTHETIC_REMOVED';}},
  '../services/identitySchemaReadiness':{IDENTITY_SCHEMA_READY:false,IDENTITY_WRITERS_READY:false}};
 const mod={exports:{}};vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../backend/scripts/accountMediaDeletionWorker.js'),'utf8'),{
  module:mod,require:n=>{if(!Object.hasOwn(deps,n))throw Error('Unexpected dependency');return deps[n];},process:{env:{},argv:[]},console:{log(){},error(){}}});
 return {run:()=>mod.exports.one('synthetic',true),calls,released,original,rollback,get removals(){return removals;}};
}
test('failed BEGIN discards once without rollback and preserves original error',async()=>{const f=fixture({fail:'BEGIN',releaseFail:true});await assert.rejects(f.run(),e=>e===f.original);assert.deepEqual(f.calls,['BEGIN']);assert.deepEqual(f.released,[f.original]);assert.equal(f.removals,0);});
test('uncertain COMMIT never retries storage or rolls back',async()=>{const f=fixture({fail:'COMMIT',releaseFail:true});await assert.rejects(f.run(),e=>e===f.original);assert.equal(f.removals,1);assert.equal(f.calls.at(-1),'COMMIT');assert.ok(!f.calls.includes('ROLLBACK'));assert.equal(f.calls.filter(q=>q==='COMMIT').length,1);assert.deepEqual(f.released,[f.original]);});
test('failed rollback on no-job path cannot become successful deferral',async()=>{const f=fixture({found:false,rollbackFail:true,releaseFail:true});await assert.rejects(f.run(),e=>e.code==='ACCOUNT_MEDIA_ROLLBACK_FAILED');assert.equal(f.removals,0);assert.deepEqual(f.released,[f.rollback]);assert.equal(f.calls.filter(q=>q==='ROLLBACK').length,1);});
test('successful COMMIT releases once without rollback',async()=>{const f=fixture();assert.equal(await f.run(),'COMPLETE_SYNTHETIC_REMOVED');assert.deepEqual(f.released,[undefined]);assert.equal(f.calls.at(-1),'COMMIT');});
test('statement error survives rollback and release failures',async()=>{const f=fixture({fail:"SET LOCAL lock_timeout = '3s'",rollbackFail:true,releaseFail:true});await assert.rejects(f.run(),e=>e===f.original);assert.deepEqual(f.released,[f.rollback]);assert.equal(f.removals,0);});
