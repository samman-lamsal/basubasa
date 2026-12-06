'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),vm=require('node:vm'),fs=require('node:fs'),path=require('node:path');
const root=path.resolve(__dirname,'..');
function load(rel,env,requireFn){const m={exports:{}};vm.runInNewContext(fs.readFileSync(path.join(root,rel),'utf8'),{module:m,exports:m.exports,process:{env},require:requireFn,console});return m.exports;}
const r2={headObject(){throw Error('NO_IO');},getObject(){throw Error('NO_IO');}};
test('missing receipt credentials reject before loading storage, pg, or production db bootstrap',()=>{
 const seen=[];const m=load('backend/services/r2ScannerWorkerComposition.js',{},name=>{
  seen.push(name);if(name==='./r2ScannerAttestedBytes')return require('../backend/services/r2ScannerAttestedBytes');throw Error('UNEXPECTED_DEPENDENCY');
 });
 assert.throws(()=>m.composeProductionR2Reader(),{code:'R2_SCANNER_RECEIPT_CONFIG_MISSING'});
 assert.deepEqual(seen,['./r2ScannerAttestedBytes']);
});
test('composition closes an owned receipt pool exactly once without opening a connection',async()=>{
 let closed=0,created=0;const m=load('backend/services/r2ScannerWorkerComposition.js',{BASUBASA_SCANNER_RECEIPT_DB_PASSWORD:'synthetic-only'},name=>{
  if(name==='./r2ScannerAttestedBytes')return require('../backend/services/r2ScannerAttestedBytes');
  if(name==='pg')return {Pool:class {constructor(options){created++;assert.equal(options.max,2);}connect(){throw Error('NO_CONNECTION');}async end(){closed++;}}};
  if(name==='../config/database')return {databaseConfig:()=>({})};throw Error(name);
 });
 const reader=m.composeProductionR2Reader({webPool:{},r2});assert.equal(typeof reader,'function');
 await Promise.all([reader.close(),reader.close()]);assert.equal(created,1);assert.equal(closed,1);
});
test('composition never closes a borrowed receipt pool',async()=>{
 const m=load('backend/services/r2ScannerWorkerComposition.js',{},name=>{
  if(name==='./r2ScannerAttestedBytes')return require('../backend/services/r2ScannerAttestedBytes');throw Error(name);
 });
 const reader=m.composeProductionR2Reader({workerPool:{connect(){throw Error('NO_CONNECTION');},end(){throw Error('CALLER_OWNS_POOL');}},webPool:{},r2});
 await reader.close();
});
for(const mode of ['success','scan-failure','invalid-workers'])test('entry closes owned reader after '+mode,async()=>{
 const events=[],reader=async()=>{};reader.close=async()=>{events.push('close');};
 const m=load('backend/scripts/mediaSafetyRunOnce.js',{BASUBASA_R2_SCANNER_ENABLED:'1'},name=>{
  if(name==='../services/mediaSafetyCycle')return {async runModerationCycle({imageRunOne,videoRunOne}){await imageRunOne();await videoRunOne();events.push('complete');}};
  if(name==='../services/r2ScannerWorkerComposition')return {composeProductionR2Reader:()=>reader};throw Error('NO_BOOTSTRAP:'+name);
 });
 const workers=mode==='invalid-workers'?{}:{image:{async runOne({readVerifiedR2Bytes}){assert.equal(readVerifiedR2Bytes,reader);events.push('image');if(mode==='scan-failure')throw Error('scan failure');}},video:{async runOne(){events.push('video');}}};
 if(mode==='success')await m.runOnce({workers});else await assert.rejects(m.runOnce({workers}));
 assert.equal(events.at(-1),'close');assert.equal(events.filter(x=>x==='close').length,1);
 if(mode==='success')assert.deepEqual(events,['image','video','complete','close']);
});
