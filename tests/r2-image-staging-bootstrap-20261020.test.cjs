'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {prepareStagingImageAssembly}=require('../review_proposals/r2ImageStagingBootstrap_REVIEW_ONLY.cjs');
const {isImageUploadCutoverAssembly}=require('../review_proposals/r2ImageUploadCutoverAssembly_REVIEW_ONLY.cjs');
const DB='basubasa_staging_0123456789abcdef';
const LOGIN='basubasa_r2_image_login';
const WORKER='basubasa_r2_image_worker';
const goodWorker={database_name:DB,pg18:true,private_socket:true,writer_installed:true,
 writer_execute:true,journal_insert:true,journal_update:true,journal_select:true,
 accounts_select:false,direct_media_insert:false,direct_media_update:false,journal_delete:false};
const goodWeb={database_name:DB,pg18:true,private_socket:true,
 session_role:'basubasa_web_staging',effective_role:'basubasa_web_staging',
 superuser:false,create_db:false,create_role:false,replication:false,bypass_rls:false,
 may_set_image_worker:false,quota_installed:true,quota_execute:true,
 direct_media_insert:false,direct_media_update:false,journal_insert:false,
 journal_update:false,journal_delete:false};
function fixture({worker=goodWorker,web=goodWeb,loginName=LOGIN,workerName=WORKER,loginPermission=true,webError=false}={}){
 const calls=[];const releases=[];let role=LOGIN;
 const loginPool={async connect(){calls.push('worker.connect');return {
  async query(sql){calls.push('worker.query');
   if(sql.includes('pg_has_role'))return {rowCount:1,rows:[{session_role:loginName,effective_role:loginName,can_login:true,superuser:false,create_db:false,create_role:false,replication:false,bypass_rls:false,may_set_worker:loginPermission}]};
   if(sql==='SET ROLE basubasa_r2_image_worker'){role=WORKER;return {}};
   if(sql.includes('session_user AS session_role'))return {rowCount:1,rows:[{session_role:loginName,effective_role:workerName,can_login:false,superuser:false,create_db:false,create_role:false,replication:false,bypass_rls:false}]};
   if(sql.includes('current_user AS effective_role'))return {rowCount:1,rows:[{effective_role:role,superuser:false,create_db:false,create_role:false,replication:false,bypass_rls:false}]};
   if(sql.includes('current_database()'))return {rowCount:1,rows:[worker]};
   throw Error('Unknown worker query');
  },release(error){releases.push(['worker',error])}
 }}};
 const webPool={async connect(){calls.push('web.connect');return {
  async query(sql){calls.push('web.query');if(webError)throw Error('web query failed');
   if(sql.includes('current_database()'))return {rowCount:1,rows:[web]};
   throw Error('Unknown web query');
  },release(error){releases.push(['web',error])}
 }},async query(){calls.push('web.mutation');throw Error('Unapproved web operation')}};
 const r2={async uploadBuffer(){},async headObject(){},async getObject(){}};
 return {input:{webPool,loginPool,r2,signingKey:'a'.repeat(64),expectedDatabase:DB},calls,releases};
}
async function deny(f,overrides={}){
 await assert.rejects(prepareStagingImageAssembly({...f.input,...overrides}),{code:'R2_IMAGE_STAGING_BOUNDARY_REQUIRED'});
 assert.ok(!f.calls.includes('web.mutation'),'no web quota mutation before verification');
}
test('accepts web and worker only in the same private scratch database with strict ACLs',async()=>{
 const f=fixture();const assembly=await prepareStagingImageAssembly(f.input);
 assert.equal(isImageUploadCutoverAssembly(assembly),true);
 assert.deepEqual(Object.keys(assembly).sort(),['attachPrivate','avatarLimiter','imageLimiter']);
 assert.deepEqual(f.calls.slice(0,2),['web.connect','web.query']);
 assert.equal(f.calls.filter(x=>x==='worker.connect').length,1);
 assert.equal(f.releases.length,2);
 assert.ok(f.releases.every(x=>x[1] instanceof Error));
});
test('refuses non-scratch database names before connecting',async()=>{
 for(const name of ['socialapp_db','socialapp_test','basubasa_staging_foo','basubasa_image_abcdef012345678z','',undefined]){
  const f=fixture();await deny(f,{expectedDatabase:name});assert.equal(f.calls.length,0);
 }
});
test('refuses a web pool connected to a DIFFERENT database before borrowing worker',async()=>{
 const f=fixture({web:{...goodWeb,database_name:'socialapp_db'}});
 await deny(f);assert.equal(f.calls.includes('worker.connect'),false);
 assert.deepEqual(f.releases.map(x=>x[0]),['web']);
});
test('rejects web pool privilege escalation and any journal DML',async()=>{
 const required=['pg18','private_socket','quota_installed','quota_execute'];
 const denied=['superuser','create_db','create_role','replication','bypass_rls','may_set_image_worker','direct_media_insert','direct_media_update','journal_insert','journal_update','journal_delete'];
 for(const field of [...required,...denied]){
  const f=fixture({web:{...goodWeb,[field]:required.includes(field)?false:true}});
  await deny(f);assert.equal(f.calls.includes('worker.connect'),false,field);
 }
 for(const role of [LOGIN,WORKER,'',null]){
  const f=fixture({web:{...goodWeb,session_role:role,effective_role:role}});
  await deny(f);
 }
 const f=fixture({web:{...goodWeb,effective_role:'another_role'}});await deny(f);
});
test('refuses bad web response or query failure without borrowing dedicated login',async()=>{
 for(const config of [{web:null},{web:{}},{webError:true}]){
  const f=fixture(config);await deny(f);assert.equal(f.calls.includes('worker.connect'),false);
 }
});
test('rejects missing worker permission and direct DML grants',async()=>{
 const required=['pg18','private_socket','writer_installed','writer_execute','journal_insert','journal_update','journal_select'];
 const denied=['accounts_select','direct_media_insert','direct_media_update','journal_delete'];
 for(const field of [...required,...denied]){
  const f=fixture({worker:{...goodWorker,[field]:required.includes(field)?false:true}});
  await deny(f);assert.equal(f.releases.length,2,field);
 }
});
test('mismatched worker database and other broken probes reject and retire connections',async()=>{
 for(const worker of [{...goodWorker,database_name:'basubasa_image_1111111111111111'},null,{}, {...goodWorker,pg18:1}]){
  const f=fixture({worker});await deny(f);assert.equal(f.releases.length,2);
 }
});
test('invalid dedicated LOGIN or SET membership stops before worker probe',async()=>{
 for(const config of [{loginName:'basubasa_web'}, {loginPermission:false}, {workerName:'basubasa_web'}]){
  const f=fixture(config);await deny(f);
  assert.equal(f.calls.filter(x=>x==='worker.query').length<4,true);
  assert.equal(f.releases.length,2);
 }
});
test('refuses identical web and worker pool',async()=>{
 const f=fixture();await deny(f,{loginPool:f.input.webPool});assert.equal(f.calls.length,0);
});
test('review only; no app/server/media-route import and release latch still false',()=>{
 const root=path.resolve(__dirname,'..');const name='r2ImageStagingBootstrap_REVIEW_ONLY.cjs';
 for(const rel of ['backend/app.js','backend/server.js','backend/routes/media.js']){
  const file=path.join(root,rel);if(fs.existsSync(file))assert.equal(fs.readFileSync(file,'utf8').includes(name),false);
 }
 assert.match(fs.readFileSync(path.join(root,'backend/services/r2AttestedImageRouteReview.js'),'utf8'),/RELEASE_APPROVED_IN_SOURCE = false/);
});
