'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {moderationFailureCode}=require('../backend/services/moderationFailureCode');
const {runModerationCycle}=require('../backend/services/mediaSafetyCycle');
test('unknown names, messages and inherited codes are not diagnostic categories',()=>{
 for(const e of [null,'private',{code:'PrivateSyntheticABC123',name:'PrivateSyntheticDEF456'},
  {message:'DailyModerationCapReached'},Object.create({code:'DailyModerationCapReached'})]){
  assert.equal(moderationFailureCode(e),'ScannerReadOrModelFailure');
 }
 assert.equal(moderationFailureCode({},'PrivateSyntheticABC123'),'ScannerReadOrModelFailure');
});
test('throwing getters and proxy descriptors cannot interrupt failure handling',()=>{
 let read=false;
 const e={get code(){read=true;throw Error('private');},get name(){read=true;throw Error('private');}};
 assert.equal(moderationFailureCode(e),'ScannerReadOrModelFailure');assert.equal(read,false);
 assert.equal(moderationFailureCode(new Proxy({},{getOwnPropertyDescriptor(){throw Error('private');}})),
  'ScannerReadOrModelFailure');
});
test('quota, lease and transport categories retain exact allowlisted semantics',()=>{
 for(const code of ['DailyModerationCapReached','ScannerResultCommitUncertain','ETIMEDOUT','MissingReceipt']){
  assert.equal(moderationFailureCode({code}),code);
 }
});
test('scheduler logs only safe categories and still attempts video after failures',async()=>{
 const logs=[],attempts=[];const logger={log:x=>logs.push(x),error:x=>logs.push(x)};
 await assert.rejects(runModerationCycle({logger,imageRunOne:async()=>{
  attempts.push('image');throw {code:'PrivateSyntheticABC123',name:'PrivateSyntheticDEF456'};
 },videoRunOne:async()=>{attempts.push('video');}}),e=>e.code==='ModerationCyclePartialFailure'&&e.failures===3);
 assert.deepEqual(attempts,['image','image','image','video']);
 assert.equal(logs.some(x=>x.includes('PrivateSynthetic')),false);
 assert.equal(logs.filter(x=>x.includes('ModerationWorkerError')).length,3);
});
