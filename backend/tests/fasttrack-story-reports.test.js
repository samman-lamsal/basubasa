'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const path=require('node:path');
const {Pool}=require('pg');
require('dotenv').config({path:path.join(__dirname,'..','.env.test'),override:true,quiet:true});
for(const [k,v] of Object.entries({NODE_ENV:'test',DB_NAME:'socialapp_test',DB_HOST:'/var/run/postgresql',DB_USER:'samman'}))assert.equal(process.env[k],v);
const pool=new Pool({host:process.env.DB_HOST,port:Number(process.env.DB_PORT||5432),database:'socialapp_test',user:'samman',password:process.env.DB_PASSWORD});
const URL='http://127.0.0.1:3001';
async function api(url,token,method='GET',body){
 const r=await fetch(URL+url,{method,headers:{...(token?{Authorization:`Bearer ${token}`}:{}) ,...(body===undefined?{}:{'Content-Type':'application/json'})},
  ...(body===undefined?{}:{body:JSON.stringify(body)})});
 const json=await r.json().catch(()=>null);
 return {status:r.status,json};
}
function expected(r,status=200){assert.equal(r.status,status,`${r.status} ${r.json?.error||''}`);return r.json;}
async function account(prefix){
 const username=prefix+crypto.randomBytes(5).toString('hex');
 const email=username+'@basubasa.invalid';const password='FasttrackReportsTestPassword123!';
 const a=expected(await api('/api/auth/register',null,'POST',{accountType:'normal',email,username,password,displayName:prefix}),201);
 await pool.query('UPDATE accounts SET email_verified_at=NOW() WHERE id=$1',[a.account.id]);
 const login=expected(await api('/api/auth/login',null,'POST',{email,password}));
 return {id:a.account.id,token:login.accessToken};
}
async function image(owner){
 const id=crypto.randomUUID();
 await pool.query(`INSERT INTO media_assets (id,owner_account_id,storage_provider,object_key,media_type,purpose,mime_type,size_bytes,width,height,status,public_delivery_status)
  VALUES ($1,$2,$3,$4,'image','post','image/webp',2621440,1280,720,'ready','pending')`,[id,owner.id,'r2',`posts/images/${id}.webp`]);
 const job=await pool.query(`UPDATE media_safety_jobs SET status='clear',model_provider='openai',
  result_summary='{"flagged":false,"triggered_categories":[]}'::jsonb,completed_at=NOW(),last_error_code=NULL,
  lease_expires_at=NULL,updated_at=NOW() WHERE media_id=$1`,[id]);
 assert.equal(job.rowCount,1);
 return id;
}
async function hold(media,exists){
 const r=await pool.query('SELECT reason FROM basubasa_media_cleanup_holds WHERE media_id=$1',[media]);
 assert.equal(r.rowCount,exists?1:0);
 if(exists)assert.equal(r.rows[0].reason,'basubasa_story_report');
}
test('FastTrack Story reporting: audience, duplicates, moderation, highlight, evidence and removal',async()=>{
 assert.equal((await pool.query('SELECT current_database() db')).rows[0].db,'socialapp_test');
 assert.ok((await pool.query("SELECT to_regclass('public.basubasa_story_reports') AS t")).rows[0].t);
 await pool.query('TRUNCATE TABLE accounts CASCADE');
 try{
  const owner=await account('ftreportowner'),viewer=await account('ftreportview'),stranger=await account('ftreportother');
  const mod=await account('ftreportmod');
  await pool.query("UPDATE accounts SET role='moderator' WHERE id=$1",[mod.id]);
  const media=await image(owner);
  const story=expected(await api('/api/stories',owner.token,'POST',{mediaId:media,caption:'Report demo'}),201).story;
  const url='/api/reports/stories';
  expected(await api(url,null,'POST',{storyId:story.id,reason:'spam'}),401);
  expected(await api(url,viewer.token,'POST',{storyId:'bad',reason:'spam'}),400);
  expected(await api(url,owner.token,'POST',{storyId:story.id,reason:'spam'}),403);
  expected(await api('/api/moderation/story-reports',viewer.token),403);
  await pool.query('UPDATE normal_profiles SET is_private=TRUE WHERE account_id=$1',[owner.id]);
  expected(await api(url,stranger.token,'POST',{storyId:story.id,reason:'spam'}),404);
  await pool.query('INSERT INTO follows(follower_account_id,followed_account_id) VALUES($1,$2)',[viewer.id,owner.id]);
  await pool.query('INSERT INTO blocks(blocker_account_id,blocked_account_id) VALUES($1,$2)',[owner.id,viewer.id]);
  expected(await api(url,viewer.token,'POST',{storyId:story.id,reason:'spam'}),404);
  await pool.query('DELETE FROM blocks WHERE blocker_account_id=$1 AND blocked_account_id=$2',[owner.id,viewer.id]);
  const first=expected(await api(url,viewer.token,'POST',{storyId:story.id,reason:'nudity',details:'Flag this media'}),201).report;
  await hold(media,true);
  expected(await api(url,viewer.token,'POST',{storyId:story.id,reason:'spam'}),409);
  const listed=expected(await api('/api/moderation/story-reports',mod.token));
  assert.ok(listed.reports.some(r=>r.id===first.id && r.storyId===story.id));
  expected(await api(`/api/moderation/story-reports/${first.id}/claim`,mod.token,'POST',{}));
  expected(await api(`/api/moderation/story-reports/${first.id}/dismiss`,stranger.token,'POST',{note:'not an issue'}),403);
  expected(await api(`/api/moderation/story-reports/${first.id}/dismiss`,mod.token,'POST',{note:'unsubstantiated'}));
  await hold(media,false);
  // Expired Story: ordinary Story reporting stops, retained Highlight reporting continues.
  const highlight=expected(await api('/api/highlights',owner.token,'POST',{title:'Pinned'}),201).highlight;
  expected(await api(`/api/highlights/${highlight.id}/items`,owner.token,'POST',{storyId:story.id}),201);
  await pool.query(`UPDATE stories SET created_at=NOW()-interval '48 hours',
     expires_at=NOW()-interval '24 hours' WHERE id=$1`,[story.id]);
  expected(await api(url,viewer.token,'POST',{storyId:story.id,reason:'spam'}),404);
  expected(await api(url,stranger.token,'POST',{storyId:story.id,highlightId:highlight.id,reason:'spam'}),404);
  const another=expected(await api(url,viewer.token,'POST',
    {storyId:story.id,highlightId:highlight.id,reason:'harassment'}),201).report;
  await hold(media,true);
  expected(await api(url,viewer.token,'POST',{storyId:story.id,highlightId:highlight.id,reason:'spam'}),409);
  expected(await api(`/api/moderation/story-reports/${another.id}/claim`,mod.token,'POST',{}));
  expected(await api(`/api/moderation/story-reports/${another.id}/remove`,mod.token,'POST',{note:'Violation confirmed'}));
  assert.equal((await pool.query('SELECT deleted_at FROM stories WHERE id=$1',[story.id])).rows[0].deleted_at!==null,true);
  assert.equal(expected(await api(`/api/highlights/${highlight.id}`,viewer.token)).highlight.items.length,0);
  expected(await api(`/api/highlights/${highlight.id}/items/${story.id}/media`,viewer.token),404);
  await hold(media,false);
  const events=await pool.query('SELECT action FROM basubasa_story_report_events WHERE report_id=$1 ORDER BY created_at',[another.id]);
  assert.deepEqual(events.rows.map(r=>r.action),['claim','remove']);
  assert.equal((await pool.query('SELECT COUNT(*)::int n FROM basubasa_story_reports WHERE status=$1',['resolved'])).rows[0].n,1);
  console.log('FASTTRACK STORY REPORT PRIVACY, HIGHLIGHT, EVIDENCE HOLD, CLAIM, DISMISS, REMOVE: PASSED');
 }finally{
  await pool.query('TRUNCATE TABLE accounts CASCADE');
  await pool.end();
 }
});
