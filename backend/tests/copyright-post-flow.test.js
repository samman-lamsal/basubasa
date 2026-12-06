'use strict';
// Requires a running WSL-only test server on :3001 with copyright flag ON.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const path=require('node:path');
const jwt=require('jsonwebtoken');
const {Pool}=require('pg');
require('dotenv').config({path:path.join(__dirname,'..','.env.test'),override:true,quiet:true});
assert.equal(process.env.NODE_ENV,'test');
assert.equal(process.env.DB_NAME,'socialapp_test');
assert.equal(process.env.DB_HOST,'/var/run/postgresql');
assert.equal(process.env.BASUBASA_COPYRIGHT_ENABLED,'1');
const pool=new Pool({host:process.env.DB_HOST,port:Number(process.env.DB_PORT||5432),database:process.env.DB_NAME,user:process.env.DB_USER,password:process.env.DB_PASSWORD});
const base='http://127.0.0.1:3001';
async function call(uri,token,method='GET',data){
 const r=await fetch(base+uri,{method,headers:{...(token?{Authorization:`Bearer ${token}`}:{}) ,
 ...(data===undefined?{}:{'Content-Type':'application/json'})},
 ...(data===undefined?{}:{body:JSON.stringify(data)})});
 return {status:r.status,body:await r.json().catch(()=>null)};
}
function expect(r,status=200){assert.equal(r.status,status,`Got ${r.status}: ${JSON.stringify(r.body)}`);return r.body;}
function uid(){return crypto.randomUUID();}
const created=[];let noticeId=null;let appealId=null;
async function account(role='user'){
 const id=uid(),email='cptest-'+id+'@example.invalid';
 const r=await pool.query(`INSERT INTO public.accounts(id,account_type,email,password_hash,email_verified_at)
 VALUES($1,'normal',$2,'unused-test-password-hash',clock_timestamp())
 RETURNING auth_version`,[id,email]);
 if(role==='moderator') await pool.query("UPDATE public.accounts SET role='moderator' WHERE id=$1",[id]);
 created.push(id);
 return {id,token:jwt.sign({sub:id,authVersion:r.rows[0].auth_version},process.env.JWT_ACCESS_SECRET,{expiresIn:'10m'})};
}
const submitted=(postId)=>({targetType:'post',targetId:postId,legalName:'Example Copyright Claimant',
 workDescription:'Original written material produced and owned by the rights holder.',
 rightsExplanation:'I created the original work and believe the reported post copies it without authorization.',
 evidenceUrl:'https://example.org/work',signature:'Example Copyright Claimant',goodFaith:true,accuracy:true});
test('Copyright post: auth, conflicts, sworn notice, reviewer, removal, redacted owner view and appeal',async()=>{
 assert.equal((await pool.query('SELECT current_database() db')).rows[0].db,'socialapp_test');
 assert.ok((await pool.query("SELECT to_regclass('public.basubasa_copyright_cases') t")).rows[0].t);
 let contentId=null;
 try {
  const owner=await account(), claimant=await account(), mod=await account('moderator'), reviewMod=await account('moderator');
  contentId=uid();
  await pool.query(`INSERT INTO public.posts (id,account_id,content) VALUES($1,$2,'Evidence in post')`,[contentId,owner.id]);
  const data=submitted(contentId);
  expect(await call('/api/copyright/notices',null,'POST',data),401);
  expect(await call('/api/copyright/notices',owner.token,'POST',data),403);
  expect(await call('/api/copyright/notices',claimant.token,'POST',{...data,accuracy:false}),400);
  const made=expect(await call('/api/copyright/notices',claimant.token,'POST',data),201);
  noticeId=made.case.id;
  expect(await call('/api/copyright/notices',claimant.token,'POST',data),409);
  assert.ok(expect(await call('/api/copyright/notices/mine',claimant.token)).cases.some(c=>c.id===noticeId));
  const unauth=await call('/api/copyright/moderation/notices',claimant.token);
  expect(unauth,403);
  const listed=expect(await call('/api/copyright/moderation/notices',mod.token));
  assert.ok(listed.cases.find(c=>c.id===noticeId)?.workDescription);
  assert.equal(JSON.stringify(listed.cases).includes('claimantEmail'),false);
  expect(await call(`/api/copyright/moderation/notices/${noticeId}/private`,mod.token),403);
  expect(await call(`/api/copyright/moderation/notices/${noticeId}/claim`,mod.token,'POST',{}));
  expect(await call(`/api/copyright/moderation/notices/${noticeId}/remove`,reviewMod.token,'POST',
   {note:'Independent ownership documentation reviewed.'}),403);
  expect(await call(`/api/copyright/moderation/notices/${noticeId}/remove`,mod.token,'POST',
   {note:'Original ownership evidence supports removal.'}));
  assert.ok((await pool.query('SELECT deleted_at FROM public.posts WHERE id=$1',[contentId])).rows[0].deleted_at);
  const ownerCases=expect(await call('/api/copyright/notices/against-me',owner.token)).cases;
  assert.ok(ownerCases.some(c=>c.id===noticeId));
  assert.equal(JSON.stringify(ownerCases).includes('claimantEmail'),false);
  expect(await call(`/api/copyright/notices/${noticeId}/appeal`,claimant.token,'POST',{
   statement:'I created the disputed original work myself and can show files.',signature:'Owner Name',goodFaith:true}),404);
  const appeal=expect(await call(`/api/copyright/notices/${noticeId}/appeal`,owner.token,'POST',{
   statement:'I created the disputed original work myself and can show the source files.',signature:'Owner Name',goodFaith:true}),201);
  appealId=appeal.appeal.id;
  expect(await call(`/api/copyright/notices/${noticeId}/appeal`,owner.token,'POST',{
   statement:'I created the disputed original work myself and can show the source files.',signature:'Owner Name',goodFaith:true}),409);
  expect(await call(`/api/copyright/moderation/appeals/${appealId}/escalate`,reviewMod.token,'POST',{
   note:'Human legal review needed before any potential restoration.'}));
  assert.ok((await pool.query('SELECT deleted_at FROM public.posts WHERE id=$1',[contentId])).rows[0].deleted_at,
   'Escalating appeal does not automatically restore removed content');
  const events=(await pool.query('SELECT action FROM public.basubasa_copyright_events WHERE case_id=$1 ORDER BY id',[noticeId])).rows.map(x=>x.action);
  assert.deepEqual(events,['notice_submitted','claim','remove','appeal_submitted','appeal_escalated']);
  console.log('COPYRIGHT NOTICE + REVIEW + REMOVAL + REDACTED OWNER VIEW + APPEAL: PASS');
 }finally{
  // Fixture-only cleanup. Does not truncate unrelated test data.
  if(noticeId){await pool.query('DELETE FROM public.basubasa_copyright_events WHERE case_id=$1',[noticeId]);
   await pool.query('DELETE FROM public.basubasa_copyright_appeals WHERE case_id=$1',[noticeId]);
   await pool.query('DELETE FROM public.basubasa_copyright_cases WHERE id=$1',[noticeId]);}
  if(contentId)await pool.query('DELETE FROM public.posts WHERE id=$1',[contentId]);
  if(created.length)await pool.query('DELETE FROM public.accounts WHERE id=ANY($1::uuid[])',[created]);
  await pool.end();
 }
});
