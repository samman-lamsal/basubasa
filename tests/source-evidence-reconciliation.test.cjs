'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {classify,safeRead}=require('../tools/sourceEvidenceReconciliation.cjs');
const a='a'.repeat(64),b='b'.repeat(64),c='c'.repeat(64);
test('matching baseline and exact archive patch are distinct evidence',()=>{
 assert.equal(classify({expected:a,current:a}),'BASELINE_MATCH');
 assert.equal(classify({expected:a,current:b,patch:b}),'ARCHIVE_PATCH_MATCH');
});
test('observed changes never become reviewed just by recalculating a hash',()=>{
 assert.equal(classify({expected:a,current:b,observed:b}),'UNREVIEWED_LOCAL_CHANGE');
});
test('local scope record remains local evidence and later drift is detected',()=>{
 assert.equal(classify({expected:a,current:b,overlays:[b]}),'SCOPED_LOCAL_RECORD');
 assert.equal(classify({expected:a,current:c,observed:b,overlays:[b]}),'UNRECORDED_DRIFT');
});
test('malformed or newline-terminated hashes fail closed',()=>{
 for(const current of [b+'\n','123',null,4])assert.throws(()=>classify({expected:a,current}));
});
test('unsafe and credential paths refuse before filesystem reads',()=>{
 for(const rel of ['../x','C:/x','/x','a\\x','a//x','.env','.env.local','backend/db.js','node_modules/x','a/./x'])
  assert.throws(()=>safeRead(process.cwd(),rel),/UNSAFE_PATH/);
});
