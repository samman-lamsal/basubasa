"use strict";
// DISPOSABLE socialapp_test ONLY. Integration fixture resets accounts CASCADE.
const {test} = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const path = require("node:path");
const {Pool} = require("pg");
require("dotenv").config({path:path.join(__dirname,"..",".env.test"),override:true});
for(const [k,v] of Object.entries({NODE_ENV:"test",DB_NAME:"socialapp_test",DB_HOST:"/var/run/postgresql",DB_USER:"samman"})) assert.equal(process.env[k],v);
const pool = new Pool({host:"/var/run/postgresql",database:"socialapp_test",user:"samman"});
const BASE = "http://127.0.0.1:3001";
async function api(route,token,method="GET",body) {
  const r=await fetch(BASE+route,{method,headers:{...(token?{Authorization:`Bearer ${token}`}:{}) ,...(body===undefined?{}:{"Content-Type":"application/json"})},...(body===undefined?{}:{body:JSON.stringify(body)})});
  return {status:r.status,body:await r.json().catch(()=>null)};
}
function ok(r,status=200){assert.equal(r.status,status,`${r.status}: ${JSON.stringify(r.body)}`);return r.body;}
async function makeUser(prefix){
  const username=prefix+crypto.randomBytes(6).toString("hex");
  const email=username+"@basubasa.invalid";
  const password="Stage2EMediaContract123!";
  const reg=ok(await api("/api/auth/register",null,"POST",{accountType:"normal",username,email,password,displayName:prefix}),201);
  const id=reg.account.id;
  await pool.query("UPDATE accounts SET email_verified_at=NOW() WHERE id=$1",[id]);
  const token=ok(await api("/api/auth/login",null,"POST",{email,password})).accessToken;
  assert.ok(token);return {id,token,username};
}
async function createMedia(owner,purpose,type,provider="r2"){
  const id=crypto.randomUUID();
  const key=purpose==="post" ? `posts/images/${id}.webp` : type==="video" ? `reels/videos/${id}.mp4`:`reels/thumbnails/${id}.webp`;
  const mime=type==="video" ? "video/mp4":"image/webp";
  await pool.query(`INSERT INTO media_assets(id,owner_account_id,storage_provider,object_key,media_type,purpose,mime_type,size_bytes,width,height,status,public_delivery_status,public_delivery_approved_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,1024,720,1280,'ready','approved',NOW())`,[id,owner.id,provider,key,type,purpose,mime]);
  return {id,key,provider};
}
function checkRef(ref,id,isPrivate,provider){
  const publicR2=`${BASE}/api/media/public/${id}`;
  const privateR2=`${BASE}/api/media/private/${id}`;
  assert.equal(ref.mediaId,id);
  assert.equal(ref.mediaUrl || ref.url,isPrivate && provider==='r2'?privateR2: provider==='r2'?publicR2:`${BASE}/media/posts/images/${id}.webp`);
  assert.equal(ref.mediaRequiresAuth ?? ref.requiresAuth,isPrivate);
  assert.equal(ref.mediaTransport ?? ref.transport,isPrivate?'bearer-fetch':'public');
}
test("Stage2E authenticated media response contract across post and reel views",async()=>{
  assert.equal((await pool.query("SELECT current_database() AS db")).rows[0].db,"socialapp_test");
  await pool.query("TRUNCATE TABLE accounts CASCADE");
  try {
    const owner=await makeUser("mediaeowner");
    const follower=await makeUser("mediaefoll");
    const outsider=await makeUser("mediaeouts");
    const image=await createMedia(owner,"post","image");
    const video=await createMedia(owner,"reel","video");
    const thumb=await createMedia(owner,"reel","image");
    const post=crypto.randomUUID(),reel=crypto.randomUUID();
    const publicPostImage=`${BASE}/api/media/public/${image.id}`;
    await pool.query("INSERT INTO posts(id,account_id,content,media_id,media_url) VALUES ($1,$2,'Stage2E private response contract',$3,$4)",[post,owner.id,image.id,publicPostImage]);
    await pool.query("INSERT INTO reels(id,account_id,video_media_id,thumbnail_media_id,caption,duration_ms,width,height) VALUES ($1,$2,$3,$4,'Stage2E reel contract',8000,720,1280)",[reel,owner.id,video.id,thumb.id]);
    await pool.query("UPDATE normal_profiles SET is_private=TRUE WHERE account_id=$1",[owner.id]);
    await pool.query("INSERT INTO follows(follower_account_id,followed_account_id) VALUES ($1,$2)",[follower.id,owner.id]);
    const detail=ok(await api(`/api/posts/${post}`,follower.token)).post;
    checkRef(detail,image.id,true,"r2");
    assert.equal((await api(`/api/posts/${post}`,outsider.token)).status,404);
    const feed=ok(await api("/api/posts",follower.token)).posts.find(x=>x.id===post);
    assert.ok(feed);checkRef(feed,image.id,true,"r2");
    const following=ok(await api("/api/posts/following",follower.token)).posts.find(x=>x.id===post);
    assert.ok(following);checkRef(following,image.id,true,"r2");
    const profilePosts=ok(await api(`/api/profiles/${owner.username}/posts`,follower.token)).posts.find(x=>x.id===post);
    assert.ok(profilePosts);checkRef(profilePosts,image.id,true,"r2");
    const searched=ok(await api("/api/search?q=Stage2E",follower.token)).posts.find(x=>x.id===post);
    assert.ok(searched);checkRef(searched,image.id,true,"r2");
    ok(await api(`/api/saved/${post}`,follower.token,"POST",{}));
    const saved=ok(await api("/api/saved",follower.token)).posts.find(x=>x.id===post);
    assert.ok(saved);checkRef(saved,image.id,true,"r2");
    const rd=ok(await api(`/api/reels/${reel}`,follower.token)).reel;
    assert.ok(rd);checkRef(rd.video,video.id,true,"r2");checkRef(rd.thumbnail,thumb.id,true,"r2");
    const rf=ok(await api("/api/reels",follower.token)).reels.find(x=>x.id===reel);
    assert.ok(rf);checkRef(rf.video,video.id,true,"r2");
    assert.equal((await api(`/api/reels/${reel}`,outsider.token)).status,404);
    await pool.query("DELETE FROM follows WHERE follower_account_id=$1 AND followed_account_id=$2",[follower.id,owner.id]);
    assert.equal((await api(`/api/posts/${post}`,follower.token)).status,404);
    assert.equal((await api(`/api/reels/${reel}`,follower.token)).status,404);
    await pool.query("UPDATE normal_profiles SET is_private=FALSE WHERE account_id=$1",[owner.id]);
    checkRef(ok(await api(`/api/posts/${post}`)).post,image.id,false,"r2");
    const publicReel=ok(await api(`/api/reels/${reel}`)).reel;
    checkRef(publicReel.video,video.id,false,"r2");
    console.log("STAGE2E POST, FEED, PROFILE, SEARCH, SAVED, REEL MEDIA URL CONTRACT: PASSED");
    console.log("STAGE2E PUBLIC, PRIVATE, APPROVED, REVOKED AND ANONYMOUS: VERIFIED");
  } finally {
    await pool.query("TRUNCATE TABLE accounts CASCADE");
    await pool.end();
  }
});
