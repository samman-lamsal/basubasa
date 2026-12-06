"use strict";
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {createAttestedModerationCycle}=require('../review_proposals/r2AcceptedModerationCycle_REVIEW_ONLY.cjs');

function deps(){
  const trace=[];
  const workerPool={connect:async()=>{throw Error('reader must not connect until media is inspected')}};
  const webPool={query:async()=>{throw Error('web login must never be used for receipts')}};
  const r2={headObject:async()=>{throw Error('no remote call in composition test')},getObject:async()=>{throw Error('no remote call in composition test')}};
  const imageWorker={runOne:async({readVerifiedR2Bytes})=>{assert.equal(typeof readVerifiedR2Bytes,'function');trace.push(['image',readVerifiedR2Bytes]);}};
  const videoWorker={runOne:async({readVerifiedR2Bytes})=>{assert.equal(typeof readVerifiedR2Bytes,'function');trace.push(['video',readVerifiedR2Bytes]);}};
  const logger={log(){},error(){}};
  return {trace,workerPool,webPool,r2,imageWorker,videoWorker,logger};
}

test('real sequential cycle injects same SHA-attested reader to all image and video worker attempts',async()=>{
  const x=deps();
  const runner=createAttestedModerationCycle(x);
  const res=await runner.run({logger:x.logger});
  assert.deepEqual(res,{attempts:4,failed:0});
  assert.deepEqual(x.trace.map(x=>x[0]),['image','image','image','video']);
  assert.equal(new Set(x.trace.map(x=>x[1])).size,1);
});

test('missing worker pool, web pool, or identical pools is rejected before any work',()=>{
  for(const key of ['workerPool','webPool']){
    const x=deps(); delete x[key];
    assert.throws(()=>createAttestedModerationCycle(x),/Separate scanner/);
  }
  const x=deps();x.webPool=x.workerPool;
  assert.throws(()=>createAttestedModerationCycle(x),/Separate scanner/);
});

test('reject missing workers and malformed storage client before any scan',()=>{
  for(const key of ['imageWorker','videoWorker']){
    const x=deps();delete x[key];
    assert.throws(()=>createAttestedModerationCycle(x),/both worker/);
  }
  const x=deps();x.r2={headObject:async()=>{}};
  assert.throws(()=>createAttestedModerationCycle(x),/isolated R2 reader/);
});

test('first worker failure still allows all bounded attempts and fails the cycle without publishing',async()=>{
  const x=deps();let count=0;
  x.imageWorker.runOne=async({readVerifiedR2Bytes})=>{assert.equal(typeof readVerifiedR2Bytes,'function');count++;if(count===1)throw Object.assign(Error('blocked'),{code:'R2_SCANNER_CONTENT_NOT_ATTESTED'});x.trace.push('image');};
  x.videoWorker.runOne=async({readVerifiedR2Bytes})=>{assert.equal(typeof readVerifiedR2Bytes,'function');x.trace.push('video');};
  await assert.rejects(createAttestedModerationCycle(x).run({logger:x.logger}),e=>e.code==='ModerationCyclePartialFailure' && e.failures===1);
  assert.deepEqual(x.trace,['image','image','video']);
});

test('proposal remains unmounted and has no write/delete/publication or pool secret acquisition',()=>{
  const root=path.resolve(__dirname,'..');
  const proposed=fs.readFileSync(path.join(root,'review_proposals/r2AcceptedModerationCycle_REVIEW_ONLY.cjs'),'utf8');
  assert.doesNotMatch(proposed,/createSignedReadUrl|uploadFile|uploadBuffer|deleteObject|process\.env|dotenv|require\(['"]pg['"]\)/);
  const targets=['backend/scripts/mediaSafetyRunOnce.js','backend/scripts/mediaSafetyVideoWorker.js','backend/services/mediaSafetyWorker.js','backend/services/mediaSafetyVideoWorker.js','backend/services/mediaSafetyCycle.js','backend/routes/media.js','backend/routes/reels.js','backend/routes/storyVideoUploads.js'];
  for(const file of targets){
    assert.doesNotMatch(fs.readFileSync(path.join(root,file),'utf8'),/r2AcceptedModerationCycle_REVIEW_ONLY/);
  }
});
