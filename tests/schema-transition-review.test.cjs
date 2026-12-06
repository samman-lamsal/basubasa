'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {validate,safePath} = require('../tools/schema-transition-review.cjs');
const root = path.resolve(__dirname,'..');
function read(relative) {
  assert.ok(safePath(relative));
  let file = root;
  assert.equal(fs.lstatSync(file).isSymbolicLink(),false);
  for (const part of relative.split('/')) {
    file = path.join(file,part);
    assert.equal(fs.lstatSync(file).isSymbolicLink(),false);
  }
  return fs.readFileSync(file);
}
const original = JSON.parse(read('review_proposals/SCHEMA_TRANSITION_REVIEW_20261019.json').toString().replace(/^\uFEFF/,''));
const copy = () => structuredClone(original);
test('actual 20 source pins validate but cannot authorize database execution',()=>{
  assert.equal(Object.keys(original.pins).length,20);
  assert.deepEqual(validate(original,read).errors,[]);
  assert.equal(validate(original,read).status,'NO_GO');
  assert.equal(validate(original,read).executionAllowed,false);
});
test('changed source bytes fail closed',()=>assert.equal(validate(original,()=>Buffer.from('changed')).status,'INVALID'));
test('missing files fail closed without exposing read errors',()=>{
  const result = validate(original,()=>{throw new Error('sensitive detail');});
  assert.equal(result.status,'INVALID'); assert.ok(!JSON.stringify(result).includes('sensitive detail'));
});
test('unsafe paths never reach reader',()=>{
  for(const p of ['../outside','C:/outside','/outside','a//b','a/../b','a\\b','.env','db.js','node_modules/x']) {
    const plan=copy(); plan.pins={[p]:'0'.repeat(64)};
    let called=false; validate(plan,()=>{called=true;}); assert.equal(called,false,p);
  }
});
test('each activation switch is refused',()=>{
  for(const field of ['executionEnabled','identitySchemaReady','identityWritersReady']) {
    const plan=copy();plan[field]=true;assert.ok(validate(plan,read).errors.includes('ACTIVATION_FORBIDDEN'));
  }
});
test('missing prerequisite stage is refused',()=>{
  const plan=copy();plan.stages.shift();assert.equal(validate(plan,read).status,'INVALID');
});
test('forward dependencies and cycles are refused',()=>{
  const plan=copy();plan.stages[0].dependsOn=['attachment-acceptance'];assert.equal(validate(plan,read).status,'INVALID');
});
test('duplicate stage is refused',()=>{
  const plan=copy();plan.stages.push(plan.stages[0]);assert.equal(validate(plan,read).status,'INVALID');
});
test('unpinned stage sources are refused',()=>{
  const plan=copy();plan.stages[0].sources.push('unreviewed.sql');assert.equal(validate(plan,read).status,'INVALID');
});
test('removing blocker inventory cannot imply approval',()=>{
  const plan=copy();plan.blockers=[];const result=validate(plan,read);assert.equal(result.status,'INVALID');assert.equal(result.executionAllowed,false);
});
test('missing review requirements are refused',()=>{
  const plan=copy();plan.stages[0].reviewRequirement='';assert.equal(validate(plan,read).status,'INVALID');
});
