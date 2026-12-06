'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),cp=require('node:child_process');
const {dependencyEntry}=require('../tools/attachment-concurrency-child.cjs');
const root=path.resolve(__dirname,'..'),hash=x=>crypto.createHash('sha256').update(x).digest('hex');
function tree(fn){const dir=fs.mkdtempSync(path.join(__dirname,'concurrency-dependency-fixture-'));try{
 const lib=path.join(dir,'node_modules/pg/lib');fs.mkdirSync(lib,{recursive:true});fs.writeFileSync(path.join(lib,'index.js'),'// synthetic offline fixture; never executed\n');
 const manifest=Buffer.from(JSON.stringify({entry:'node_modules/pg/lib/index.js',files:{'node_modules/pg/lib/index.js':hash(fs.readFileSync(path.join(lib,'index.js')))}}));
 fn(dir,manifest);
 }finally{assert.ok(dir.startsWith(__dirname+path.sep+'concurrency-dependency-fixture-'));fs.rmSync(dir,{recursive:true});}}
test('dependency validator accepts only exact inventoried payloads without loading them',()=>tree((dir,m)=>{assert.equal(dependencyEntry(dir,m,hash(m)),path.join(dir,'node_modules/pg/lib/index.js'));}));
test('dependency manifest hash mismatch fails',()=>tree((dir,m)=>assert.throws(()=>dependencyEntry(dir,m,'0'.repeat(64)),/MANIFEST_MISMATCH/)));
test('unmanifested payload is rejected',()=>tree((dir,m)=>{fs.writeFileSync(path.join(dir,'unexpected.js'),'not executable');assert.throws(()=>dependencyEntry(dir,m,hash(m)),/PAYLOAD_MISMATCH/);}));
test('modified dependency bytes are rejected',()=>tree((dir,m)=>{fs.appendFileSync(path.join(dir,'node_modules/pg/lib/index.js'),'changed');assert.throws(()=>dependencyEntry(dir,m,hash(m)),/PAYLOAD_MISMATCH/);}));
test('missing dependency files are rejected',()=>tree((dir,m)=>{fs.unlinkSync(path.join(dir,'node_modules/pg/lib/index.js'));assert.throws(()=>dependencyEntry(dir,m,hash(m)),/INVENTORY_MISMATCH/);}));
test('child refuses direct unapproved execution without connecting',()=>{
 const result=cp.spawnSync(process.execPath,[path.join(root,'tools/attachment-concurrency-child.cjs')],{encoding:'utf8',env:{},timeout:5000});
 assert.equal(result.status,1);assert.equal(JSON.parse(result.stdout).stage,'APPROVED_PARENT_REQUIRED');
});
test('setup preparation produces pinned SQL only, with no database or dependency driver',()=>{
 const database='basubasa_q5g_0123456789abcdef';
 const result=cp.spawnSync(process.execPath,[path.join(root,'tools/attachment-concurrency-child.cjs'),'--prepare-fixture'],{input:JSON.stringify({database,owner:database+'_guard'}),encoding:'utf8',env:{},timeout:5000});
 assert.equal(result.status,0);assert.match(result.stdout,/BEGIN;/);assert.match(result.stdout,/COMMIT;\s*$/);assert.doesNotMatch(result.stdout,/CREATE ROLE|CREATE FUNCTION pg_temp/);
});
test('lifecycle source requires single-use external approval before startup and OID-bound cleanup',()=>{
 const s=fs.readFileSync(path.join(root,'tools/run_attachment_concurrency_clone_REVIEW_ONLY.py'),'utf8');
 assert.ok(s.indexOf("with CLAIM.open('x')")<s.indexOf("'LAB_START_FAILED'"));
 assert.match(s,/actual != oid/);assert.match(s,/actual != role_oid/);assert.match(s,/not dropped/);
 assert.match(s,/create_attempted and not created/);assert.match(s,/role_attempted and not role_created/);
 assert.match(s,/NO_GO_CLEANUP_INCOMPLETE/);assert.doesNotMatch(s,/DROP OWNED|WITH \(FORCE\)|shell=True/);
 assert.match(s,/PREEXISTING_DATABASE_APPROVAL_REFUSED/);assert.match(s,/role_created = True/);
});
test('execution pins cover exact launcher source bytes',()=>{
 const pins=JSON.parse(fs.readFileSync(path.join(root,'tools/attachment_concurrency_sources.json'),'utf8'));
 assert.equal(Object.keys(pins.files).length,9);
 for(const [relative,expected] of Object.entries(pins.files))assert.equal(hash(fs.readFileSync(path.join(root,relative))),expected,relative);
});
