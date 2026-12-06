'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {createIsolatedImageStagingRuntime}=require('../review_proposals/r2ImageDualPoolStagingRuntime_REVIEW_ONLY.cjs');
const {isImageUploadCutoverAssembly}=require('../review_proposals/r2ImageUploadCutoverAssembly_REVIEW_ONLY.cjs');
const DB='basubasa_staging_0123456789abcdef';
const LOGIN='basubasa_r2_image_login';
const WORKER='basubasa_r2_image_worker';
const WEB='basubasa_web_staging';
const SOCKET='/home/samman/basubasa-auth-scratch-test_123/socket';
const events=[];const pools=[];
const workerRow={database_name:DB,pg18:true,private_socket:true,writer_installed:true,
 writer_execute:true,journal_insert:true,journal_update:true,journal_select:true,
 accounts_select:false,direct_media_insert:false,direct_media_update:false,journal_delete:false};
const webRow={database_name:DB,pg18:true,private_socket:true,
 session_role:WEB,effective_role:WEB,
 superuser:false,create_db:false,create_role:false,replication:false,bypass_rls:false,
 may_set_image_worker:false,quota_installed:true,quota_execute:true,
 direct_media_insert:false,direct_media_update:false,
 journal_insert:false,journal_update:false,journal_delete:false};
let overrides={};
class FakePool{
 constructor(opts){
  if(overrides.throwOnConstruct===opts.user)throw Error('Sensitive constructor failure');
  this.opts=opts;this.closed=false;pools.push(this);events.push('new:'+opts.user);
 }
 async connect(){
  const isImage=this.opts.user===LOGIN;
  events.push('connect:'+this.opts.user);
  let role=isImage?LOGIN:WEB;
  return {
    async query(sql){
      events.push('query:'+thisUser());
      if(isImage){
        if(sql.includes('pg_has_role'))return {rowCount:1,rows:[{session_role:LOGIN,effective_role:LOGIN,
          can_login:true,superuser:false,create_db:false,create_role:false,
          replication:false,bypass_rls:false,may_set_worker:true}]};
        if(sql==='SET ROLE basubasa_r2_image_worker'){role=WORKER;return {rowCount:0,rows:[]};}
        if(sql.includes('session_user AS session_role'))return {rowCount:1,rows:[{
          session_role:LOGIN,effective_role:WORKER,can_login:false,
          superuser:false,create_db:false,create_role:false,replication:false,bypass_rls:false}]};
        if(sql.includes('current_user AS effective_role'))return {rowCount:1,rows:[{effective_role:role,
          superuser:false,create_db:false,create_role:false,replication:false,bypass_rls:false}]};
        if(sql.includes('current_database()'))return {rowCount:1,rows:[{
          ...workerRow,...(overrides.worker||{})}]};
      }else if(sql.includes('current_database()'))return {rowCount:1,rows:[{...webRow,...(overrides.web||{})}]};
      throw Error('Unexpected query in credential probe');
      function thisUser(){return role;}
    },
    release(error){events.push('release:'+thisUser()+':'+Boolean(error));
      function thisUser(){return role;}}
  };
 }
 async query(){throw Error('Unapproved web quota write');}
 async end(){events.push('end:'+this.opts.user);this.closed=true;
  if(overrides.endErrorUser===this.opts.user)throw Error('sensitive pool close error');}
}
function input(extra={}){return {Pool:FakePool,expectedDatabase:DB,socketDir:SOCKET,port:58600,
 webPassword:'w'.repeat(40),imagePassword:'i'.repeat(40),signingKey:'a'.repeat(64),
 r2:{async uploadBuffer(){},async headObject(){},async getObject(){}},...extra};}
function reset(config={}){events.length=0;pools.length=0;overrides=config;}
async function rejected(args,code='R2_IMAGE_STAGING_CREDENTIAL_BOUNDARY_REQUIRED'){
 await assert.rejects(createIsolatedImageStagingRuntime(args),{code});
}
test('valid dual pools use distinct identities and return reviewed assembly, then close both',async()=>{
 reset();const runtime=await createIsolatedImageStagingRuntime(input());
 assert.ok(isImageUploadCutoverAssembly(runtime.assembly));
 assert.equal(pools.length,2);
 assert.deepEqual(pools.map(p=>p.opts.user),[WEB,LOGIN]);
 assert.equal(pools[0].opts.host,SOCKET);assert.equal(pools[1].opts.host,SOCKET);
 assert.equal(pools[0].opts.database,DB);assert.equal(pools[1].opts.database,DB);
 assert.equal(pools[0].opts.ssl,false);assert.equal(pools[1].opts.ssl,false);
 assert.ok(events.indexOf('connect:'+WEB)<events.indexOf('connect:'+LOGIN));
 assert.ok(events.includes('release:'+WORKER+':true'));
 await runtime.close();await runtime.close();
 assert.deepEqual(events.filter(e=>e.startsWith('end:')),[`end:${WEB}`,`end:${LOGIN}`]);
 assert.ok(pools.every(p=>p.closed));
});
test('refuses production environment before construction',async()=>{
 reset();const previous=process.env.NODE_ENV;process.env.NODE_ENV='production';
 try{await rejected(input());assert.equal(pools.length,0);}finally{
  if(previous===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=previous;}
});
test('refuses non-disposable database, TCP host, unapproved sockets, invalid port',async()=>{
 for(const options of [{expectedDatabase:'socialapp_db'},{expectedDatabase:'socialapp_test'},
  {expectedDatabase:'basubasa_staging_zzzzzzzzzzzzzzzz'},
  {socketDir:'127.0.0.1'},{socketDir:'/var/run/postgresql'},
  {socketDir:'/home/samman/basubasa-auth-scratch-test/socket/../prod'},
  {port:0},{port:65536},{port:'58600'}]){
  reset();await rejected(input(options));assert.equal(pools.length,0,JSON.stringify(options));}
});
test('refuses empty, identical, weak, control-character credentials',async()=>{
 for(const extra of [{webPassword:''},{imagePassword:'short'},
   {imagePassword:'w'.repeat(40)},{webPassword:'x\n'.repeat(20)},
   {imagePassword:'x'.repeat(260)},{signingKey:'nothex'}]){
   reset();await rejected(input(extra));assert.equal(pools.length,0);}
});
test('refuses malformed private storage dependency before constructing pools',async()=>{
 for(const r2 of [{},null,{uploadBuffer(){},headObject(){}}]){
  reset();await rejected(input({r2}));assert.equal(pools.length,0);}
});
test('web pool mismatch is caught before connecting image pool and both close',async()=>{
 reset({web:{database_name:'socialapp_db'}});await rejected(input());
 assert.equal(events.includes('connect:'+LOGIN),false);
 assert.deepEqual(events.filter(e=>e.startsWith('end:')),[`end:${WEB}`,`end:${LOGIN}`]);
});
test('worker drift denies and retires both pools',async()=>{
 reset({worker:{journal_delete:true}});await rejected(input());
 assert.ok(events.includes('connect:'+LOGIN));assert.ok(pools.every(p=>p.closed));
});
test('pool constructor failure closes first constructed pool without revealing password',async()=>{
 reset({throwOnConstruct:LOGIN});await rejected(input());
 assert.equal(pools.length,1);assert.equal(pools[0].closed,true);
});
test('pool closure error remains sanitized on failed admission',async()=>{
 reset({web:{journal_insert:true},endErrorUser:WEB});
 await rejected(input());assert.equal(pools.length,2);
 assert.equal(pools[1].closed,true);
});
test('no live route imports review-only runtime and release switch remains closed',()=>{
 const root=path.resolve(__dirname,'..');const name='r2ImageDualPoolStagingRuntime_REVIEW_ONLY.cjs';
 for(const rel of ['backend/app.js','backend/server.js','backend/routes/media.js']){
  const file=path.join(root,rel);
  if(fs.existsSync(file))assert.equal(fs.readFileSync(file,'utf8').includes(name),false);
 }
 const adapter=fs.readFileSync(path.join(root,'backend/services/r2AttestedImageRouteReview.js'),'utf8');
 assert.match(adapter,/RELEASE_APPROVED_IN_SOURCE = false/);
});
