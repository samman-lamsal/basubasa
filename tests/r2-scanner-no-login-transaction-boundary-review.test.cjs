'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {makeRestrictedReceiptReader}=require('../review_proposals/r2ScannerAttestedBytes_REVIEW_ONLY.cjs');
const MEDIA='9a9a9a9a-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
function row(change={}) {return {role:'basubasa_r2_scan_receipt_reader',login:'basubasa_r2_scan_receipt_login',read_only:'on',rolcanlogin:false,rolsuper:false,rolcreatedb:false,rolcreaterole:false,rolreplication:false,rolbypassrls:false,...change};}
function fake(change={},fail=''){
 const calls=[]; const released=[];
 const workerPool={connect:async()=>({query:async(sql,args)=>{
   calls.push({sql,args});
   if(fail==='begin' && sql==='BEGIN READ ONLY')throw Error('BEGIN_ACK_LOST');
   if(fail==='role' && sql.startsWith('SET LOCAL ROLE'))throw Error('ROLE_SWITCH_FAILED');
   if(fail==='commit' && sql==='COMMIT')throw Error('COMMIT_ACK_LOST');
   if(sql.includes('pg_catalog.pg_roles'))return {rowCount:1,rows:[row(change)]};
   if(sql.includes('basubasa_r2_upload_attempts_review_v1'))return {rowCount:1,rows:[{media_id:MEDIA}]};
   return {rowCount:0,rows:[]};
 },release:error=>{released.push(error)}})};
 return {reader:makeRestrictedReceiptReader({workerPool,webPool:{}}),calls,released};
}
test('NOLOGIN role is assumed only inside a read-only transaction, then reset on COMMIT',async()=>{
 const a=fake();assert.deepEqual(await a.reader.read(MEDIA),{media_id:MEDIA});
 assert.equal(a.released.length,1);assert.equal(a.released[0],undefined);
 assert.deepEqual(a.calls.map(c=>c.sql.startsWith('SELECT')?'SELECT':c.sql.startsWith('SET')?'SET':c.sql),
 ['BEGIN READ ONLY','SET','SELECT','SELECT','COMMIT']);
 assert.equal(a.calls[3].args[0],MEDIA);
});
test('wrong scanner LOGIN cannot access the upload journal',async()=>{
 const a=fake({login:'web_app'});await assert.rejects(a.reader.read(MEDIA),/not attested/);
 assert.equal(a.calls.some(c=>c.sql.includes('basubasa_r2_upload_attempts_review_v1')),false);
 assert.equal(a.released.length,1);assert.ok(a.released[0] instanceof Error);
});
test('not READ ONLY, LOGIN reader, or escalated privileges always fail closed',async()=>{
 for(const change of [{read_only:'off'},{rolcanlogin:true},{rolsuper:true},{rolbypassrls:true}]){
  const a=fake(change);await assert.rejects(a.reader.read(MEDIA),/not attested/);
  assert.ok(a.released[0] instanceof Error);
  assert.equal(a.calls.some(c=>c.sql==='COMMIT'),false);
 }
});
test('lost COMMIT acknowledgment always discards the role-switched connection',async()=>{
 const a=fake({},'commit');await assert.rejects(a.reader.read(MEDIA),/COMMIT_ACK_LOST/);
 assert.equal(a.calls.at(-1).sql,'COMMIT');assert.ok(a.released[0] instanceof Error);
});
test('BEGIN or role-switch failure discards connection before receipt access',async()=>{
 for(const fail of ['begin','role']){
  const a=fake({},fail);await assert.rejects(a.reader.read(MEDIA));
  assert.equal(a.calls.some(c=>c.sql.includes('basubasa_r2_upload_attempts_review_v1')),false);
  assert.ok(a.released[0] instanceof Error);
 }
});
test('role membership proposal does not enable login or grant web write permissions',()=>{
 const dir=path.resolve(__dirname,'../review_proposals');
 const sql=fs.readFileSync(path.join(dir,'20261018_r2_scan_reader_set_role_membership_REVIEW_ONLY.sql'),'utf8');
 assert.match(sql,/WITH ADMIN FALSE, INHERIT FALSE, SET TRUE/);
 assert.doesNotMatch(sql,/PASSWORD\s+['"]|GRANT\s+(INSERT|UPDATE|DELETE|ALL)/i);
 assert.match(sql,/basubasa_r2_scan_receipt_login/);
});
