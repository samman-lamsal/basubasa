"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const crypto=require("node:crypto");
const path=require("node:path");
const {Pool}=require("pg");
require("dotenv").config({path:path.join(__dirname,"..",".env.test"),override:true,quiet:true});
for(const [k,v] of Object.entries({NODE_ENV:"test",DB_NAME:"socialapp_test",DB_HOST:"/var/run/postgresql",DB_USER:"samman"}))assert.equal(process.env[k],v);
const pool=new Pool({host:process.env.DB_HOST,port:Number(process.env.DB_PORT||5432),database:"socialapp_test",user:"samman",password:process.env.DB_PASSWORD});
const BASE="http://127.0.0.1:3001";
async function api(path,token,method="GET",body){
 const headers={...(token?{Authorization:`Bearer ${token}`}:{}) ,...(body===undefined?{}:{"Content-Type":"application/json"})};
 const r=await fetch(BASE+path,{method,headers,...(body===undefined?{}:{body:JSON.stringify(body)})});
 const buffer=await r.arrayBuffer();
 const text=Buffer.from(buffer).toString("utf8");
 let json=null;try{json=JSON.parse(text);}catch{}
 return {status:r.status,headers:r.headers,bytes:buffer.byteLength,body:json};
}
function ok(r,status=200){assert.equal(r.status,status,`${r.status} ${JSON.stringify(r.body)}`);return r.body;}
async function make(name){
 const username=name+crypto.randomBytes(5).toString("hex"), email=username+"@basubasa.invalid",password="Stage3BStoriesPassword123!";
 const user=ok(await api('/api/auth/register',null,'POST',{accountType:'normal',username,email,password,displayName:name}),201);
 await pool.query('UPDATE accounts SET email_verified_at=NOW() WHERE id=$1',[user.account.id]);
 const token=ok(await api('/api/auth/login',null,'POST',{email,password})).accessToken;
 return {id:user.account.id,username,token};
}
async function imageFixture(owner, reviewer){
 const id=crypto.randomUUID();
 await pool.query(`INSERT INTO media_assets(id,owner_account_id,storage_provider,object_key,media_type,purpose,mime_type,size_bytes,width,height,status,public_delivery_status,public_delivery_approved_at)
 VALUES ($1,$2,'r2',$3,'image','post','image/webp',2621440,1280,720,'ready','approved',NOW())`,[id,owner.id,`posts/images/${id}.webp`]);
 // The media_assets INSERT automatically queues a media_safety_jobs row via
 // basubasa_media_safety_enqueue. Update that job instead of inserting it twice.
 const safety = await pool.query(`UPDATE media_safety_jobs
   SET status='clear', model_provider='openai',
       result_summary='{"flagged":false,"triggered_categories":[]}'::jsonb,
       completed_at=NOW(), last_error_code=NULL,
       lease_expires_at=NULL, updated_at=NOW()
   WHERE media_id=$1`,[id]);
 assert.equal(safety.rowCount,1,'The media safety enqueue trigger did not create the test job');
 await pool.query(`INSERT INTO media_delivery_reviews(id,media_id,reviewer_account_id,decision) VALUES ($1,$2,$3,'approve')`,[crypto.randomUUID(),id,reviewer.id]);
 return id;
}
test("Stage3B private/public story metadata, video-free image streaming, and revocation",async()=>{
 assert.equal((await pool.query('SELECT current_database() AS db')).rows[0].db,'socialapp_test');
 await pool.query('TRUNCATE TABLE accounts CASCADE');
 try {
  const owner=await make('s3owner'), follower=await make('s3follower'), outsider=await make('s3outsider');
  const image=await imageFixture(owner,owner);
  ok(await api('/api/stories',null,'POST',{mediaId:image}),401);
  ok(await api('/api/stories',outsider.token,'POST',{mediaId:image}),422);
  const created=ok(await api('/api/stories',owner.token,'POST',{mediaId:image,caption:'My test Story'}),201).story;
  assert.equal(created.media.requiresAuth,true);
  assert.equal(created.media.transport,'bearer-fetch');
  assert.ok(!JSON.stringify(created).includes('X-Amz-'));
  ok(await api('/api/stories',owner.token,'POST',{mediaId:image}),409);
  ok(await api(`/api/stories/${created.id}`,owner.token));
  ok(await api(`/api/stories/${created.id}`,outsider.token)); // public owner
  const publicBytes=await api(`/api/stories/${created.id}/media`,outsider.token);ok(publicBytes);assert.equal(publicBytes.bytes,2621440);
  assert.equal(publicBytes.headers.get('cache-control').includes('no-store'),true);
  assert.equal(publicBytes.headers.get('content-type'),'image/webp');
  const ranged=await fetch(BASE+`/api/stories/${created.id}/media`,{headers:{Authorization:`Bearer ${outsider.token}`,Range:'bytes=100-199'}});
  assert.equal(ranged.status,206);assert.equal((await ranged.arrayBuffer()).byteLength,100);
  ok(await api(`/api/stories/${created.id}/media`,null),401);
  await pool.query('UPDATE normal_profiles SET is_private=TRUE WHERE account_id=$1',[owner.id]);
  ok(await api(`/api/stories/${created.id}`,outsider.token),404);
  ok(await api(`/api/stories/${created.id}/media`,outsider.token),404);
  ok(await api(`/api/stories/users/${owner.id}`,outsider.token));
  assert.deepEqual(ok(await api(`/api/stories/users/${owner.id}`,outsider.token)).stories,[]);
  await pool.query('INSERT INTO follows(follower_account_id,followed_account_id) VALUES ($1,$2)',[follower.id,owner.id]);
  ok(await api(`/api/stories/${created.id}`,follower.token));
  const listed=ok(await api(`/api/stories/users/${owner.id}`,follower.token));assert.equal(listed.stories.length,1);
  ok(await api(`/api/stories/${created.id}/view`,follower.token,'POST',{}));
  ok(await api(`/api/stories/${created.id}/view`,follower.token,'POST',{}));
  const views=await pool.query('SELECT COUNT(*)::int AS n FROM story_views WHERE story_id=$1',[created.id]);assert.equal(views.rows[0].n,1);
  await pool.query('INSERT INTO blocks(blocker_account_id,blocked_account_id) VALUES ($1,$2)',[owner.id,follower.id]);
  ok(await api(`/api/stories/${created.id}`,follower.token),404);
  ok(await api(`/api/stories/${created.id}/media`,follower.token),404);
  await pool.query('DELETE FROM blocks WHERE blocker_account_id=$1 AND blocked_account_id=$2',[owner.id,follower.id]);
  await pool.query('DELETE FROM follows WHERE follower_account_id=$1 AND followed_account_id=$2',[follower.id,owner.id]);
  ok(await api(`/api/stories/${created.id}`,follower.token),404);
  await pool.query(`INSERT INTO media_delivery_reviews(id,media_id,reviewer_account_id,decision,created_at)
    VALUES ($1,$2,$3,'revoke',NOW()+INTERVAL '1 second')`,[crypto.randomUUID(),image,owner.id]);
  ok(await api(`/api/stories/${created.id}`,owner.token),404);
  ok(await api(`/api/stories/${created.id}/media`,owner.token),404);
  const deleted=ok(await api(`/api/stories/${created.id}`,owner.token,'DELETE'));assert.equal(deleted.deleted,true);
  ok(await api(`/api/stories/${created.id}`,owner.token),404);
  // Expiry is independently tested using fresh approved Story media.
  const secondImage=await imageFixture(owner,owner);
  const second=ok(await api('/api/stories',owner.token,'POST',{mediaId:secondImage}),201).story;
  await pool.query(`UPDATE stories SET created_at=NOW()-INTERVAL '48 hours',
    expires_at=NOW()-INTERVAL '24 hours' WHERE id=$1`,[second.id]);
  ok(await api(`/api/stories/${second.id}`,owner.token),404);
  ok(await api(`/api/stories/${second.id}/media`,owner.token),404);
  console.log('STAGE3B STORY PRIVATE/FOLLOW/BLOCK/MODERATION/STREAMING/VIEW/DELETE: PASSED');
 }finally {await pool.query('TRUNCATE TABLE accounts CASCADE');await pool.end();}
});
