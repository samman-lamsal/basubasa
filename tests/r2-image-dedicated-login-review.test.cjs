'use strict';
const test=require('node:test');const assert=require('node:assert/strict');
const fs=require('node:fs');const path=require('node:path');
const {createDedicatedImageLoginBoundary}=require('../review_proposals/r2ImageDedicatedLoginBoundary_REVIEW_ONLY.cjs');
const {isWorkerBoundImageJournal}=require('../review_proposals/r2ImageJournalRoleBoundary_REVIEW_ONLY.cjs');
const login={session_role:'basubasa_r2_image_login',effective_role:'basubasa_r2_image_login',
 can_login:true,superuser:false,create_db:false,create_role:false,replication:false,bypass_rls:false,may_set_worker:true};
const worker={session_role:'basubasa_r2_image_login',effective_role:'basubasa_r2_image_worker',
 can_login:false,superuser:false,create_db:false,create_role:false,replication:false,bypass_rls:false};
const workerProbe={effective_role:'basubasa_r2_image_worker',superuser:false,create_db:false,create_role:false,replication:false,bypass_rls:false};
function fixture({a=login,b=worker,c=workerProbe,setRoleError=false}={}){
 const q=[],releases=[];const client={async query(sql,params){q.push(sql);
 if(sql.includes('pg_has_role'))return {rowCount:1,rows:[a]};
 if(sql==='SET ROLE basubasa_r2_image_worker'){if(setRoleError)throw Error('permission denied');return {rowCount:null,rows:[]};}
 if(sql.includes('session_user AS session_role'))return {rowCount:1,rows:[b]};
 if(sql.includes('current_user AS effective_role'))return {rowCount:1,rows:[c]};
 throw new Error('Unexpected SQL in mock');},release(error){releases.push(error);}};
 const pool={async connect(){return client;}};
 const webPool={async connect(){throw Error('web must not connect');}};
 return {boundary:()=>createDedicatedImageLoginBoundary({loginPool:pool,webPool}),pool,webPool,q,releases};
}
test('dedicated login is checked before switching to the restricted worker role',async()=>{
 const f=fixture(), b=f.boundary();assert.equal(isWorkerBoundImageJournal(b),true);
 const c=await b.pool.connect();assert.equal(f.q.length,4);assert.match(f.q[0],/session_user/);
 assert.equal(f.q[1],'SET ROLE basubasa_r2_image_worker');
 assert.match(f.q[2],/session_user/);assert.match(f.q[3],/pg_catalog\.pg_roles/);
 c.release();assert.equal(f.releases.length,1);assert.ok(f.releases[0] instanceof Error);
});
test('superuser SET ROLE impersonation is refused before applying SET ROLE',async()=>{
 const f=fixture({a:{...login,session_role:'samman',effective_role:'samman',superuser:true}});
 await assert.rejects(f.boundary().pool.connect(),{code:'R2_IMAGE_DEDICATED_LOGIN_REQUIRED'});
 assert.equal(f.q.includes('SET ROLE basubasa_r2_image_worker'),false);assert.equal(f.releases.length,1);
});
test('ordinary web login cannot be substituted for the dedicated session',async()=>{
 const f=fixture({a:{...login,session_role:'basubasa_web',effective_role:'basubasa_web'}});
 await assert.rejects(f.boundary().pool.connect(),{code:'R2_IMAGE_DEDICATED_LOGIN_REQUIRED'});
 assert.equal(f.q.length,1);
});
test('restricted login without SET membership is rejected before switching roles',async()=>{
 const f=fixture({a:{...login,may_set_worker:false}});
 await assert.rejects(f.boundary().pool.connect(),{code:'R2_IMAGE_DEDICATED_LOGIN_REQUIRED'});
 assert.equal(f.q.length,1);
});
test('dedicated login with dangerous privileges cannot borrow a worker session',async()=>{
 for(const k of ['superuser','create_db','create_role','replication','bypass_rls']){
  const f=fixture({a:{...login,[k]:true}});
  await assert.rejects(f.boundary().pool.connect(),{code:'R2_IMAGE_DEDICATED_LOGIN_REQUIRED'});
  assert.equal(f.q.length,1);assert.equal(f.releases.length,1);
 }
});
test('incorrect effective worker or login session after SET ROLE is rejected',async()=>{
 for(const b of [{...worker,effective_role:'basubasa_web'},
                 {...worker,session_role:'samman'},
                 {...worker,can_login:true},
                 {...worker,superuser:true}]){
  const f=fixture({b});await assert.rejects(f.boundary().pool.connect(),{code:'R2_IMAGE_DEDICATED_LOGIN_REQUIRED'});
  assert.equal(f.releases.length,1);
 }
});
test('failed SET ROLE forces session disposal instead of attempting unsafe SQL',async()=>{
 const f=fixture({setRoleError:true});await assert.rejects(f.boundary().pool.connect(),{code:'R2_IMAGE_DEDICATED_LOGIN_REQUIRED'});
 assert.deepEqual(f.q.slice(1),['SET ROLE basubasa_r2_image_worker']);assert.equal(f.releases.length,1);
});
test('worker connection cannot be reused after release; every loan is disposed',async()=>{
 const f=fixture(), c=await f.boundary().pool.connect();c.release();c.release();assert.equal(f.releases.length,1);
 await assert.rejects(c.query('SELECT 1'),{code:'R2_IMAGE_DEDICATED_LOGIN_REQUIRED'});
});
test('web pool must not be reused as a dedicated worker login pool',()=>{
 const f=fixture();assert.throws(()=>createDedicatedImageLoginBoundary({loginPool:f.pool,webPool:f.pool}),{code:'R2_IMAGE_DEDICATED_LOGIN_REQUIRED'});
});
test('new session boundary is unmounted and cannot open active upload route',()=>{
 const root=path.join(__dirname,'..');const moduleFile='r2ImageDedicatedLoginBoundary_REVIEW_ONLY.cjs';
 for(const x of ['backend/routes/media.js','backend/services/r2AttestedImageRouteReview.js','backend/server.js']){
  const full=path.join(root,x);if(fs.existsSync(full))assert.equal(fs.readFileSync(full,'utf8').includes(moduleFile),false);
 }
 assert.match(fs.readFileSync(path.join(root,'backend/services/r2AttestedImageRouteReview.js'),'utf8'),/RELEASE_APPROVED_IN_SOURCE = false/);
});
