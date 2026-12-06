'use strict';
// Regression for scanner admission before journal-attested R2 activation.
// No DB, R2, user data, or live scanner is used here.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.resolve(__dirname,'../backend/services');

function build(type, storageProvider = 'r2') {
  const filename = path.join(ROOT, type === 'image' ? 'mediaSafetyWorker.js' : 'mediaSafetyVideoWorker.js');
  const source = fs.readFileSync(filename,'utf8');
  let leaseRecovery = 0;
  const calls = [];const order=[];
  const pool = {query: async (sql,params) => {
    // scannerChildSafetyBoundary.assertInstalled runs first: a catalog-only read, not a job read.
    if (/FROM pg_trigger t/.test(sql) && params===undefined) {order.push('boundary');return {rowCount:1,rows:[{n:2}]};}
    order.push('claim');
    calls.push({sql,params});
    if (!/^\s*WITH picked AS/.test(sql)) throw Error('unexpected database mutation or read');
    assert.match(sql,/FOR UPDATE(?: OF j)? SKIP LOCKED/);
    assert.match(sql,/storage_provider = 'local'/);
    assert.match(sql,/storage_provider = 'r2' AND \$1::boolean/);
    assert.ok(Array.isArray(params) && params.length===1 && typeof params[0]==='boolean');
    // Explicitly model the DB's storage-provider admission predicate.
    const admitted = storageProvider==='local' || (storageProvider==='r2' && params[0]);
    // We do not need to process a claimed job to test the claim boundary;
    // a no-job result keeps AI and database mutation unreachable.
    return {rowCount:0,rows:[],eligibleByStorage:admitted};
  }};
  const replacements = {
    '../db': pool,
    './mediaSafetyLeaseRecovery': {recoverExpiredProcessingLeases: async ()=>{leaseRecovery++;return 0;}},
    './openaiModeration': {moderateImageBuffer:async()=>{throw Error('must not invoke AI without claim');}},
    './storyReviewEligibility': {pendingStoryVideoSQL:'FALSE'},
    './mutedRenditionReviewEligibility': {preparedMutedRenditionSQL:'FALSE'}
  };
  delete require.cache[filename];
  const original = Module._load;
  Module._load=function(request,parent,isMain) {
    if(parent?.filename===filename && Object.hasOwn(replacements,request))return replacements[request];
    return original.call(this,request,parent,isMain);
  };
  let worker;
  try {worker=require(filename);} finally {Module._load=original;delete require.cache[filename];}
  return {worker,calls,order,source,leaseRecovery:()=>leaseRecovery};
}

for (const type of ['image','video']) {
  test(`${type}: default run leaves R2 jobs queued when verified reader absent`,async()=>{
    const t=build(type);
    const result=await t.worker.runOne();
    assert.equal(result, type==='video'?false:undefined);
    assert.equal(t.leaseRecovery(),1);
    assert.equal(t.calls.length,1);
    assert.deepEqual(t.order,['boundary','claim'],'child-safety boundary is proven before any claim');
    assert.deepEqual(t.calls[0].params,[false]);
    assert.doesNotMatch(t.calls[0].sql,/UPDATE media_safety_jobs\s+SET status = 'error'/);
  });
  test(`${type}: explicit reader allows R2 claim selection, never broadens local restriction`,async()=>{
    const t=build(type);
    await t.worker.runOne({readVerifiedR2Bytes:async()=>Buffer.alloc(0)});
    assert.deepEqual(t.calls[0].params,[true]);
    assert.equal(t.calls.length,1);
    // The old claim eligibility predicates and SKIP LOCKED remain.
    assert.match(t.calls[0].sql,/next_attempt_at <= NOW\(\)/);
    assert.match(t.calls[0].sql,/SKIP LOCKED/);
  });
  test(`${type}: local-media claim remains eligible with R2 access unavailable`,async()=>{
    const t=build(type,'local');
    await t.worker.runOne();
    assert.deepEqual(t.calls[0].params,[false]);
    assert.match(t.calls[0].sql,/storage_provider = 'local'/);
    assert.ok(t.calls[0].sql.includes("storage_provider = 'r2'"));
  });
}

test('default scheduled task does not install a verified R2 reader implicitly',()=>{
  const file=fs.readFileSync(path.resolve(__dirname,'../backend/scripts/mediaSafetyRunOnce.js'),'utf8');
  assert.match(file,/imageRunOne: imageWorker.runOne/);
  assert.match(file,/videoRunOne: videoWorker.runOne/);
  assert.doesNotMatch(file,/\.env\.r2|new Pool\(|require\(['"]pg['"]\)/);
});
