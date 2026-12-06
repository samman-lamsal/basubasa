"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {requireTrustedVideoWorker,requireSignedVideoWorker} = require("../backend/services/r2VideoHttpWorkerPortReview");
const {createSignedVideoHttpAssembly} = require("../review_proposals/r2VideoSignedHttpAttachmentAssembly_REVIEW_ONLY.cjs");
const {createVideoHttpWorkerAssembly} = require("../review_proposals/r2VideoDedicatedHttpWorkerAssembly_REVIEW_ONLY.cjs");
const root = path.resolve(__dirname,"..");
const fail = e => e?.code === "R2_VIDEO_DEDICATED_WORKER_REQUIRED";
const noWritePool = Object.freeze({connect:async()=>{throw Error("database contact forbidden");}});
const noWriteR2 = Object.freeze({
  uploadBuffer:async()=>{throw Error("storage contact forbidden");},
  headObject:async()=>{throw Error("storage contact forbidden");},
  getObject:async()=>{throw Error("storage contact forbidden");}
});
const issued = createVideoHttpWorkerAssembly({
  webPool:noWritePool,loginPool:Object.freeze({...noWritePool}),r2:noWriteR2
});

test("default and untrusted request-local assemblies fail closed",()=>{
  for(const req of [undefined,{}, {app:{}},{app:{locals:{}}},
    {app:{locals:{basubasaVideoWorkerAssembly:{attachStory(){},attachReel(){}}}}},
    {app:{locals:{basubasaVideoWorkerAssembly:Object.freeze({attachStory(){},attachReel(){}})}}}]){
      assert.throws(()=>requireTrustedVideoWorker(req),fail);
  }
});
test("only a source-issued, frozen dual journal worker may be selected",()=>{
  const found=requireTrustedVideoWorker({app:{locals:{basubasaVideoWorkerAssembly:issued}}});
  assert.equal(found,issued);
  assert.equal(Object.isFrozen(found),true);
  assert.equal(typeof found.attachStory,"function");
  assert.equal(typeof found.attachReel,"function");
});
test("source-closed routes require signed worker and never pass web pool",()=>{
  const reel=fs.readFileSync(path.join(root,"backend/routes/reels.js"),"utf8");
  const story=fs.readFileSync(path.join(root,"backend/routes/storyVideoUploads.js"),"utf8");
  const reelGate=fs.readFileSync(path.join(root,"backend/services/r2AttestedReelRouteReview.js"),"utf8");
  const storyGate=fs.readFileSync(path.join(root,"backend/services/r2AttestedStoryVideoRouteReview.js"),"utf8");
  assert.match(reelGate,/RELEASE_APPROVED_IN_SOURCE = false/);
  assert.match(storyGate,/RELEASE_APPROVED_IN_SOURCE = false/);
  for(const [src,method] of [[reel,"attachReel"],[story,"attachStory"]]){
    const i=src.indexOf("requireSignedVideoWorker(req)");
    const j=src.indexOf("videoWorker."+method+"({");
    assert.ok(i>=0 && j>i);
    const args=src.slice(j,j+430);
    assert.match(args,/principal:/);
    assert.match(args,/sessionId:req\.user\.sessionId|sessionId: req\.user\.sessionId/);
    assert.match(args,/authVersion:req\.user\.authVersion|authVersion: req\.user\.authVersion/);
    assert.doesNotMatch(args,/\bpool\s*[:,]/);
    assert.doesNotMatch(args,/\bjournal\s*[:,]/);
    assert.doesNotMatch(args,/\br2\s*[:,]/);
  }
});

test("journal-only assembly cannot impersonate signed video writer",()=>{
  assert.throws(()=>requireSignedVideoWorker({app:{locals:{basubasaSignedVideoAssembly:issued}}}),fail);
  const mockPool=()=>Object.freeze({connect:async()=>{throw Error('no real DB contact')},query:async()=>{throw Error('no DB')}});
  const signed=createSignedVideoHttpAssembly({webPool:mockPool(),journalLoginPool:mockPool(),
    storyCommitPool:mockPool(),reelCommitPool:mockPool(),r2:noWriteR2,signingKey:'fa'.repeat(32)});
  assert.strictEqual(requireSignedVideoWorker({app:{locals:{basubasaSignedVideoAssembly:signed}}}),signed);
  assert.throws(()=>requireSignedVideoWorker({app:{locals:{basubasaSignedVideoAssembly:Object.freeze({attachReel(){},attachStory(){}})}}}),fail);
});
