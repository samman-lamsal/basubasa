'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const path=require('node:path');
const {Pool}=require('pg');
require('dotenv').config({path:path.join(__dirname,'..','.env.test'),override:true,quiet:true});
for(const [key,value] of Object.entries({NODE_ENV:'test',DB_NAME:'socialapp_test',DB_HOST:'/var/run/postgresql',DB_USER:'samman',BASUBASA_PUBLIC_R2_DELIVERY:'0'}))assert.equal(process.env[key],value);
const db=new Pool({host:process.env.DB_HOST,port:Number(process.env.DB_PORT||5432),database:process.env.DB_NAME,user:process.env.DB_USER,password:process.env.DB_PASSWORD});
const BASE='http://127.0.0.1:3001';
async function api(route,token,method='GET',body){
 const response=await fetch(BASE+route,{method,headers:{...(token?{Authorization:`Bearer ${token}`}:{}),...(body===undefined?{}:{'Content-Type':'application/json'})},...(body===undefined?{}:{body:JSON.stringify(body)})});
 const buf=Buffer.from(await response.arrayBuffer());let json=null;try{json=JSON.parse(buf.toString('utf8'));}catch{}
 return {status:response.status,body:json,bytes:buf.length,headers:response.headers};
}
function check(result,code=200){assert.equal(result.status,code,JSON.stringify(result.body));return result.body;}
async function user(tag){
 const name=tag+crypto.randomBytes(6).toString('hex'),email=name+'@basubasa.invalid',password='3G2C-Test-Password-97147!';
 const created=check(await api('/api/auth/register',null,'POST',{accountType:'normal',username:name,email,password,displayName:tag}),201);
 await db.query('UPDATE accounts SET email_verified_at=NOW() WHERE id=$1',[created.account.id]);
 const token=check(await api('/api/auth/login',null,'POST',{email,password})).accessToken;
 return {id:created.account.id,token};
}
async function video(owner,duration=2300){
 const id=crypto.randomUUID();
 await db.query(`INSERT INTO media_assets(id,owner_account_id,storage_provider,object_key,media_type,purpose,mime_type,size_bytes,width,height,status,public_delivery_status)
 VALUES($1,$2,'r2',$3,'video','story','video/mp4',5242880,720,1280,'ready','pending')`,[id,owner.id,`reels/videos/${id}.mp4`]);
 await db.query(`INSERT INTO story_video_uploads(media_id,owner_account_id,duration_ms,width,height)
 VALUES($1,$2,$3,720,1280)`,[id,owner.id,duration]);
 return id;
}
async function approve(owner,id){
 const summary={scan_type:'sampled_video_frames',frames_scanned:12,review_frame_numbers:[],further_review_required:true};
 const updated=await db.query(`UPDATE media_safety_jobs SET status='review',model_provider='openai',completed_at=NOW(),
 last_error_code=NULL,lease_expires_at=NULL,result_summary=$2::jsonb,updated_at=NOW() WHERE media_id=$1`,[id,JSON.stringify(summary)]);
 assert.equal(updated.rowCount,1);
 await db.query(`UPDATE media_assets SET public_delivery_status='approved',public_delivery_approved_at=NOW() WHERE id=$1`,[id]);
 await db.query(`INSERT INTO media_delivery_reviews(id,media_id,reviewer_account_id,decision)
 VALUES($1,$2,$3,'approve')`,[crypto.randomUUID(),id,owner.id]);
}
test('Stage3G2C: only owner can attach reviewed video with server-attested duration, revocable bytes',async()=>{
 assert.equal((await db.query('SELECT current_database() AS db')).rows[0].db,'socialapp_test');
 await db.query('TRUNCATE TABLE accounts CASCADE');
 try{
  const owner=await user('attachown'),stranger=await user('attachother');
  const media=await video(owner,2300);
  check(await api('/api/stories',owner.token,'POST',{mediaId:media,caption:'pending'}),422);
  await approve(owner,media);
  check(await api('/api/stories',stranger.token,'POST',{mediaId:media,caption:'steal'}),422);
  check(await api('/api/stories',owner.token,'POST',{mediaId:media,durationMs:29000}),422);
  // The SQL trigger also protects direct writes: a client cannot claim arbitrary duration.
  await assert.rejects(db.query(`INSERT INTO stories(account_id,media_id,duration_ms) VALUES($1,$2,29000)`,[owner.id,media]),
    error=>error.code==='23514');
  const created=check(await api('/api/stories',owner.token,'POST',{mediaId:media,caption:'approved video'}),201).story;
  assert.equal(created.durationMs,2300);
  assert.equal(created.media.type,'video');
  assert.equal(created.media.mimeType,'video/mp4');
  assert.equal(created.media.requiresAuth,true);
  assert.equal(created.media.transport,'bearer-fetch');
  assert.ok(!JSON.stringify(created).includes('X-Amz-'));
  check(await api('/api/stories',owner.token,'POST',{mediaId:media}),422);
  const privateVideo=await api(created.media.url,owner.token);
  check(privateVideo,206);assert.equal(privateVideo.bytes,1048576);
  assert.equal(privateVideo.headers.get('content-type'),'video/mp4');
  check(await api(created.media.url,null),401);
  const otherMedia=await video(owner,1800);await approve(owner,otherMedia);
  await db.query('UPDATE normal_profiles SET is_private=TRUE WHERE account_id=$1',[owner.id]);
  const otherStory=check(await api('/api/stories',owner.token,'POST',{mediaId:otherMedia}),201).story;
  check(await api(otherStory.media.url,stranger.token),404);
  await db.query('INSERT INTO follows(follower_account_id,followed_account_id) VALUES($1,$2)',[stranger.id,owner.id]);
  check(await api(otherStory.media.url,stranger.token),206);
  await db.query('DELETE FROM follows WHERE follower_account_id=$1 AND followed_account_id=$2',[stranger.id,owner.id]);
  check(await api(otherStory.media.url,stranger.token),404);
  await db.query(`INSERT INTO media_delivery_reviews(id,media_id,reviewer_account_id,decision,created_at)
 VALUES($1,$2,$3,'revoke',NOW()+INTERVAL '2 seconds')`,[crypto.randomUUID(),media,owner.id]);
  check(await api(created.media.url,owner.token),404);
  assert.equal((await db.query('SELECT COUNT(*)::int AS n FROM stories WHERE media_id=$1',[media])).rows[0].n,1);
  console.log('STAGE3G2C ATTACHMENT: PENDING DENIED / OWNER / DURATION / REVOCATION / RANGES PASSED');
 }finally{await db.query('TRUNCATE TABLE accounts CASCADE');await db.end();}
});
