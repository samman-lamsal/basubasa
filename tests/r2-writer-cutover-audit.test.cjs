'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const cp=require('node:child_process');
const {audit,assertCutoverAllowed,EXPECTED}=require('../tools/r2-writer-cutover-audit.cjs');
const ROOT=path.resolve(__dirname,'..');
const baseline=audit(ROOT);

function tempCopy(fn) {
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'basubasa-r2-cutover-review-'));
  try {
    for(const rel of [...Object.keys(EXPECTED),...baseline.latches.map(x=>x.file)]) {
      const destination=path.join(folder,'backend',rel);
      fs.mkdirSync(path.dirname(destination),{recursive:true});
      fs.copyFileSync(path.join(ROOT,'backend',rel),destination);
    }
    return fn(folder);
  } finally {fs.rmSync(folder,{force:true,recursive:true});}
}

test('writer inventory fails closed and never grants upload or deletion cutover',()=>{
  assert.equal(baseline.status,'NO_GO');
  assert.equal(baseline.activationAuthorized,false);
  assert.equal(baseline.physicalDeletionAuthorized,false);
  assert.ok(baseline.writeSites.length>=7);
});
test('all seven currently observed unjournaled writer and transport locations are recorded',()=>{
  for(const rel of Object.keys(EXPECTED)) assert.ok(baseline.writeSites.some(x=>x.file===rel),rel);
});
test('mirroring is separately inventoried; local-to-R2 mirror is not treated as journal proof',()=>{
  const mirror=baseline.writeSites.find(x=>x.file==='services/r2Mirror.js');
  assert.match(mirror.classification,/unjournaled/);
  assert.ok(baseline.blockers.some(x=>x.includes('mirror')));
});
test('copyright muted-rendition worker is separately inventoried as an R2 writer',()=>{
  const write=baseline.writeSites.find(x=>x.file==='services/reelAudioPrivateRendition.js');
  assert.match(write.classification,/unjournaled/);
});
test('all reviewed feature latches including legacy mirror stay source-disabled',()=>{
  assert.equal(baseline.latches.length,4);
  assert.deepEqual(baseline.latchOpen,[]);
});
test('unknown new upload source is surfaced as an unreviewed writer',()=>tempCopy(folder=>{
  const p=path.join(folder,'backend/services/unreviewedCloudWriter.js');
  fs.writeFileSync(p,'async function write(r2){return r2.uploadBuffer({});}\n');
  const report=audit(folder);
  assert.deepEqual(report.unreviewed,['services/unreviewedCloudWriter.js']);
  assert.equal(report.activationAuthorized,false);
}));
test('removed or rewritten known uploader never automatically yields GO',()=>tempCopy(folder=>{
  fs.writeFileSync(path.join(folder,'backend/services/r2Mirror.js'),'module.exports=async()=>false;\n');
  const report=audit(folder);
  assert.deepEqual(report.missingKnown,['services/r2Mirror.js']);
  assert.equal(report.status,'NO_GO');
}));
test('opening an old source latch triggers an independent blocker',()=>tempCopy(folder=>{
  const p=path.join(folder,'backend/services/r2AttestedStoryVideoRouteReview.js');
  const source=fs.readFileSync(p,'utf8');
  assert.match(source,/RELEASE_APPROVED_IN_SOURCE = false/);
  fs.writeFileSync(p,source.replace('RELEASE_APPROVED_IN_SOURCE = false','RELEASE_APPROVED_IN_SOURCE = true'));
  const report=audit(folder);
  assert.deepEqual(report.latchOpen,['services/r2AttestedStoryVideoRouteReview.js']);
}));
test('cutover guard rejects and exposes blockers rather than providing a bypass flag',()=>{
  assert.throws(()=>assertCutoverAllowed(ROOT),error=>
    error.code==='R2_JOURNAL_FULL_WRITER_CUTOVER_UNACCEPTED' && error.blockers.length>=7);
});
test('executable audit exits nonzero for CI even with environment flags enabled',()=>{
  const run=cp.spawnSync(process.execPath,[path.join(ROOT,'tools/r2-writer-cutover-audit.cjs')],{
    env:{...process.env,BASUBASA_R2_MIRROR:'1',BASUBASA_R2_FIRST:'1',
      BASUBASA_ATTESTED_REEL_WRITERS:'enabled'},encoding:'utf8',timeout:15000});
  assert.equal(run.status,2,run.stderr);
  const result=JSON.parse(run.stdout);
  assert.equal(result.status,'NO_GO');
  assert.equal(result.activationAuthorized,false);
});
