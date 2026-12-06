'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const gate = require('../review_proposals/r2ModerationScheduledPort_20261020_REVIEW_ONLY.cjs');
const SOURCE = fs.readFileSync(path.resolve(__dirname,'../backend/scripts/mediaSafetyRunOnce.js'),'utf8');

function runner({nodeEnv='test', local='YES'}={}) {
  const calls=[];
  const mod = {exports:{}};
  const scoped = {env:{NODE_ENV:nodeEnv,BASUBASA_EXPLICIT_LOCAL_SCANNER_ACCEPTANCE:local},exitCode:0};
  const mocks = {
    'dotenv':{config:()=>calls.push('dotenv')},
    '../db':{end:async()=>calls.push('close')},
    '../services/mediaSafetyWorker':{runOne:async()=>calls.push('legacy-image')},
    '../services/mediaSafetyVideoWorker':{runOne:async()=>calls.push('legacy-video')},
    '../services/mediaSafetyCycle':{runModerationCycle:async({imageRunOne,videoRunOne})=>{
      calls.push('legacy-cycle');await imageRunOne();await videoRunOne();return {attempts:4,failed:0};
    }},
    '../../review_proposals/r2ModerationScheduledPort_20261020_REVIEW_ONLY.cjs':gate
  };
  function req(name) {calls.push('require:'+name);assert.ok(Object.hasOwn(mocks,name),'unexpected require '+name);return mocks[name];}
  req.main={};
  vm.runInNewContext(SOURCE,{module:mod,exports:mod.exports,require:req,process:scoped,console}, {filename:'mediaSafetyRunOnce.js'});
  return {runOnce:mod.exports.runOnce,calls,scoped};
}
function fakeDeps(onWorker) {
  const workerPool={connect:async()=>{throw Error('no real database access in offline factory test');}};
  const webPool={query:async()=>{throw Error('web pool must not read journal');}};
  const r2={headObject:async()=>{throw Error('no external R2');},getObject:async()=>{throw Error('no external R2');}};
  const imageWorker={runOne:async({readVerifiedR2Bytes})=>onWorker('image',readVerifiedR2Bytes)};
  const videoWorker={runOne:async({readVerifiedR2Bytes})=>onWorker('video',readVerifiedR2Bytes)};
  return {workerPool,webPool,r2,imageWorker,videoWorker};
}
async function withAcceptance(fn){
  const before=[process.env.NODE_ENV,process.env.BASUBASA_EXPLICIT_LOCAL_SCANNER_ACCEPTANCE];
  process.env.NODE_ENV='test';process.env.BASUBASA_EXPLICIT_LOCAL_SCANNER_ACCEPTANCE='YES';
  try {return await fn();}
  finally {
    if(before[0]===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=before[0];
    if(before[1]===undefined)delete process.env.BASUBASA_EXPLICIT_LOCAL_SCANNER_ACCEPTANCE;
    else process.env.BASUBASA_EXPLICIT_LOCAL_SCANNER_ACCEPTANCE=before[1];
  }
}
const logger=Object.freeze({log(){},error(){}});

test('ordinary scheduled cron retains image/video calls and never imports review port',async()=>{
  const s=runner({nodeEnv:'production',local:'YES'});
  const result=await s.runOnce({logger});
  assert.equal(result.attempts,4);
  assert.deepEqual(s.calls.filter(x=>x.startsWith('legacy-')),
    ['legacy-cycle','legacy-image','legacy-video']);
  assert.equal(s.calls.some(x=>x.includes('r2ModerationScheduledPort')),false);
  assert.equal(s.calls.includes('close'),false);
});

test('environment variables alone cannot activate the scanner without an explicit port',async()=>{
  const s=runner();await s.runOnce({logger});
  assert.equal(s.calls.some(x=>x.includes('r2ModerationScheduledPort')),false);
});

test('forged port is refused before calling run or workers',async()=>{
  const s=runner();let calls=0;
  await assert.rejects(s.runOnce({attestedCycle:{run(){calls++;}},logger}),e=>e.code==='R2_SCANNER_UNTRUSTED_PORT');
  assert.equal(calls,0);
});

test('the local attested cycle injects exactly the same verified reader into all four scanner attempts',async()=>{
 await withAcceptance(async()=>{
  const seen=[];
  const port=gate.createLocalAttestedModerationPort(fakeDeps((kind,read)=>{
    assert.equal(typeof read,'function');seen.push({kind,read});
  }));
  const s=runner();
  const result=await s.runOnce({attestedCycle:port,logger});
  assert.deepEqual(result,{attempts:4,failed:0});
  assert.deepEqual(seen.map(x=>x.kind),['image','image','image','video']);
  assert.equal(new Set(seen.map(x=>x.read)).size,1);
  assert.equal(s.calls.includes('legacy-cycle'),false);
 });
});

test('attested injection is rejected by scheduled process in production mode',async()=>{
 await withAcceptance(async()=>{
  const port=gate.createLocalAttestedModerationPort(fakeDeps(()=>{}));
  await assert.rejects(runner({nodeEnv:'production',local:'YES'}).runOnce({attestedCycle:port}),e=>e.code==='R2_SCANNER_NOT_RELEASED');
  await assert.rejects(runner({nodeEnv:'test',local:'NO'}).runOnce({attestedCycle:port}),e=>e.code==='R2_SCANNER_NOT_RELEASED');
 });
});

test('port refuses creation and execution outside explicit local acceptance',async()=>{
 const saved=process.env.NODE_ENV;
 try {
  process.env.NODE_ENV='production';
  assert.throws(()=>gate.createLocalAttestedModerationPort(fakeDeps(()=>{})),e=>e.code==='R2_SCANNER_NOT_RELEASED');
 } finally {if(saved===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=saved;}
 await withAcceptance(async()=>{
  const port=gate.createLocalAttestedModerationPort(fakeDeps(()=>{}));
  process.env.NODE_ENV='production';
  await assert.rejects(port.run({logger}),e=>e.code==='R2_SCANNER_NOT_RELEASED');
 });
});

test('the attested port refuses overlapping cycles and releases latch after failure',async()=>{
 await withAcceptance(async()=>{
  let unlock,fail=false,count=0;
  const latch=new Promise(r=>unlock=r);
  const port=gate.createLocalAttestedModerationPort(fakeDeps(async()=>{
    count++;if(fail)throw Object.assign(Error('fail'),{code:'R2_SCANNER_CONTENT_NOT_ATTESTED'});
    if(count===1)await latch;
  }));
  const pending=port.run({logger});
  await assert.rejects(port.run({logger}),e=>e.code==='ModerationCycleAlreadyRunning');
  unlock();await pending;
  fail=true;
  await assert.rejects(port.run({logger}),e=>e.code==='ModerationCyclePartialFailure');
  fail=false;
  assert.deepEqual(await port.run({logger}),{attempts:4,failed:0});
 });
});

test('no production R2, approval, SQL migration or secret bootstrap was added',()=>{
 assert.doesNotMatch(SOURCE,/createSignedReadUrl|deleteObject|uploadBuffer|\.env\.r2|require\(['"]pg['"]\)/);
 const portCode=fs.readFileSync(path.resolve(__dirname,'../review_proposals/r2ModerationScheduledPort_20261020_REVIEW_ONLY.cjs'),'utf8');
 assert.doesNotMatch(portCode,/createSignedReadUrl|deleteObject|uploadBuffer|process\.env\.[A-Z_]*PASSWORD|require\(['"]pg['"]\)/);
 assert.match(SOURCE,/require\.main === module/);
});
