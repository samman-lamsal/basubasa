"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const crypto=require("node:crypto");
const path=require("node:path");
const {Pool}=require("pg");
require("dotenv").config({path:path.join(__dirname,"..",".env.test"),override:true,quiet:true});
for(const [k,v] of Object.entries({NODE_ENV:"test",DB_NAME:"socialapp_test",DB_HOST:"/var/run/postgresql",DB_USER:"samman",BASUBASA_PUBLIC_R2_DELIVERY:"0"}))
 assert.equal(process.env[k],v);
const db=new Pool({host:process.env.DB_HOST,port:Number(process.env.DB_PORT||5432),database:process.env.DB_NAME,user:process.env.DB_USER,password:process.env.DB_PASSWORD});
const BASE="http://127.0.0.1:3001";
async function api(route,token,method="GET",body,headers={}){
 const r=await fetch(BASE+route,{method,headers:{...(token?{Authorization:`Bearer ${token}`}:{}) ,...(body===undefined?{}:{"Content-Type":"application/json"}),...headers},...(body===undefined?{}:{body:JSON.stringify(body)})});
 const buf=Buffer.from(await r.arrayBuffer());let data=null;try{data=JSON.parse(buf.toString("utf8"));}catch{}
 return {status:r.status,body:data,bytes:buf.length,headers:r.headers};
}
function ok(r,status=200){assert.equal(r.status,status,JSON.stringify(r.body));return r.body;}
async function account(tag){
 const username=tag+crypto.randomBytes(6).toString("hex"),email=username+"@basubasa.invalid",password="Stage3GSecureVideoStoryTest123!";
 const a=ok(await api("/api/auth/register",null,"POST",{accountType:"normal",username,email,password,displayName:tag}),201);
 await db.query("UPDATE accounts SET email_verified_at=NOW() WHERE id=$1",[a.account.id]);
 const token=ok(await api("/api/auth/login",null,"POST",{email,password})).accessToken;
 return {id:a.account.id,token};
}
async function mediaFixture(owner,{video=true,approved=true,durationMs=15000}={}){
 const id=crypto.randomUUID(),size=video?5242880:2621440;
 const objectKey=video?`reels/videos/${id}.mp4`:`posts/images/${id}.webp`;
 await db.query(`INSERT INTO media_assets(id,owner_account_id,storage_provider,object_key,media_type,purpose,mime_type,size_bytes,width,height,status,public_delivery_status,public_delivery_approved_at)
 VALUES($1,$2,'r2',$3,$4,$5,$6,$7,720,1280,'ready',$8::varchar,CASE WHEN $8::varchar='approved' THEN NOW() ELSE NULL END)`,
 [id,owner.id,objectKey,video?'video':'image',video?'story':'post',video?'video/mp4':'image/webp',size,approved?'approved':'pending']);
 if(video)await db.query(`INSERT INTO public.story_video_uploads(media_id,owner_account_id,duration_ms,width,height)
 VALUES($1,$2,$3,720,1280)`,[id,owner.id,durationMs]);
 const summary=video?{scan_type:'sampled_video_frames',frames_scanned:12,review_frame_numbers:[],further_review_required:true}:
  {flagged:false,triggered_categories:[]};
 const updated=await db.query(`UPDATE media_safety_jobs SET status=$2,model_provider='openai',
 result_summary=$3::jsonb,completed_at=NOW(),last_error_code=NULL,lease_expires_at=NULL,updated_at=NOW() WHERE media_id=$1`,
 [id,video?'review':'clear',JSON.stringify(summary)]);
 assert.equal(updated.rowCount,1);
 if(approved)await db.query(`INSERT INTO media_delivery_reviews(id,media_id,reviewer_account_id,decision)
 VALUES($1,$2,$3,'approve')`,[crypto.randomUUID(),id,owner.id]);
 return id;
}
async function deniedSql(sql,params){
 try{await db.query(sql,params);assert.fail('Expected DB metadata guard to reject');}
 catch(e){if(e.code!=='23514'&&e.code!=='23514'&&e.code!=='23502')throw e;}
}
test("Stage3G: private, approved, manually-reviewed video Stories, Highlight ranges and revocation",async()=>{
 assert.equal((await db.query('SELECT current_database() AS db')).rows[0].db,'socialapp_test');
 await db.query('TRUNCATE TABLE accounts CASCADE');
 try{
  const owner=await account('g3owner'),follower=await account('g3follow'),outsider=await account('g3other');
  const mid=await mediaFixture(owner),pending=await mediaFixture(owner,{approved:false,durationMs:12000});
  const videoId=(await db.query(`INSERT INTO stories(account_id,media_id,caption,duration_ms)
    VALUES($1,$2,'Secure video Story',15000) RETURNING id`,[owner.id,mid])).rows[0].id;
  const pendingId=(await db.query(`INSERT INTO stories(account_id,media_id,caption,duration_ms)
    VALUES($1,$2,'Never public before review',12000) RETURNING id`,[owner.id,pending])).rows[0].id;
  ok(await api(`/api/stories/${pendingId}`,owner.token),404);
  ok(await api(`/api/stories/${pendingId}/media`,owner.token),404);
  ok(await api('/api/stories',owner.token,'POST',{mediaId:mid,durationMs:15000}),422); // upload path deliberately OFF
  const story=ok(await api(`/api/stories/${videoId}`,owner.token)).story;
  assert.equal(story.durationMs,15000);
  assert.equal(story.media.mimeType,'video/mp4');assert.equal(story.media.transport,'bearer-fetch');
  assert.ok(!JSON.stringify(story).includes('X-Amz-'));
  const path=story.media.url;
  const video=await api(path,outsider.token);ok(video,206);
  assert.equal(video.bytes,1048576);assert.equal(video.headers.get('content-type'),'video/mp4');
  assert.ok(video.headers.get('cache-control').includes('no-store'));
  assert.equal(video.headers.get('content-range'),`bytes 0-1048575/5242880`);
  const second=await api(path,outsider.token,'GET',undefined,{Range:'bytes=2097152-'});ok(second,206);
  assert.equal(second.headers.get('content-range'),`bytes 2097152-3145727/5242880`);
  ok(await api(path,outsider.token,'GET',undefined,{Range:'bytes=999999999-'}),416);
  ok(await api(path,null),401);
  // No unrelated purpose, size, or bogus duration can create a video Story.
  await deniedSql(`INSERT INTO stories(account_id,media_id,duration_ms) VALUES($1,$2,45000)`,[owner.id,await mediaFixture(owner)]);
  // Highlight retains the approved video after normal 24h expiry.
  const h=ok(await api('/api/highlights',owner.token,'POST',{title:'Videos'}),201).highlight;
  ok(await api(`/api/highlights/${h.id}/items`,owner.token,'POST',{storyId:videoId}),201);
  await db.query(`UPDATE stories SET created_at=NOW()-INTERVAL '2 days',expires_at=NOW()-INTERVAL '1 day' WHERE id=$1`,[videoId]);
  ok(await api(`/api/stories/${videoId}`,owner.token),404);
  const detail=ok(await api(`/api/highlights/${h.id}`,owner.token)).highlight;
  assert.equal(detail.items.length,1);assert.equal(detail.items[0].durationMs,15000);
  const hUrl=detail.items[0].media.url;
  const highlightMedia=await api(hUrl,owner.token,'GET',undefined,{Range:'bytes=1000-1999'});
  ok(highlightMedia,206);assert.equal(highlightMedia.bytes,1000);
  await db.query('UPDATE normal_profiles SET is_private=TRUE WHERE account_id=$1',[owner.id]);
  ok(await api(hUrl,outsider.token),404);
  await db.query('INSERT INTO follows(follower_account_id,followed_account_id) VALUES($1,$2)',[follower.id,owner.id]);
  ok(await api(hUrl,follower.token),206);
  await db.query('INSERT INTO blocks(blocker_account_id,blocked_account_id) VALUES($1,$2)',[owner.id,follower.id]);
  ok(await api(hUrl,follower.token),404);
  await db.query('DELETE FROM blocks WHERE blocker_account_id=$1 AND blocked_account_id=$2',[owner.id,follower.id]);
  await db.query('DELETE FROM follows WHERE follower_account_id=$1 AND followed_account_id=$2',[follower.id,owner.id]);
  ok(await api(hUrl,follower.token),404);
  await db.query(`INSERT INTO media_delivery_reviews(id,media_id,reviewer_account_id,decision,created_at)
    VALUES($1,$2,$3,'revoke',NOW()+INTERVAL '1 second')`,[crypto.randomUUID(),mid,owner.id]);
  ok(await api(hUrl,owner.token),404);
  assert.equal(ok(await api(`/api/highlights/${h.id}`,owner.token)).highlight.items.length,0);
  console.log('STAGE3G VIDEO READ, RANGE, HUMAN MODERATION, HIGHLIGHTS, PRIVACY/REVOCATION: PASSED');
 }finally{await db.query('TRUNCATE TABLE accounts CASCADE');await db.end();}
});
