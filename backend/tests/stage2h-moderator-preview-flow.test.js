"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const crypto=require("node:crypto");
const path=require("node:path");
const {Pool}=require("pg");
require("dotenv").config({path:path.join(__dirname,"..",".env.test"),override:true});
for (const [k,v] of Object.entries({
    NODE_ENV:"test",DB_NAME:"socialapp_test",DB_HOST:"/var/run/postgresql",
    DB_USER:"samman", BASUBASA_R2_FIRST:"0",BASUBASA_PUBLIC_R2_DELIVERY:"0"
})) assert.equal(process.env[k],v,`Unsafe test env: ${k}`);
const pool=new Pool({host:"/var/run/postgresql",user:"samman",database:"socialapp_test"});
const base="http://127.0.0.1:3001";
async function req(url,token,extra={}) {
    const {headers={},...rest}=extra;
    return fetch(base+url,{...rest,redirect:"manual",headers:{...(token?{Authorization:`Bearer ${token}`}:{}) ,...headers}});
}
async function json(url,method,body,token) {
    const r=await req(url,token,{method,headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
    return {status:r.status,data:await r.json().catch(()=>null)};
}
async function user(prefix) {
    const username=prefix+crypto.randomBytes(5).toString("hex");
    const email=username+"@basubasa.invalid";
    const password="BasubasaModeratorPreview123!";
    const reg=await json("/api/auth/register","POST",{accountType:"normal",username,email,password,displayName:prefix});
    assert.equal(reg.status,201,JSON.stringify(reg.data));
    const id=reg.data.account.id;
    await pool.query("UPDATE accounts SET email_verified_at=NOW() WHERE id=$1",[id]);
    const login=await json("/api/auth/login","POST",{email,password});
    assert.equal(login.status,200,JSON.stringify(login.data));
    return {id,token:login.data.accessToken};
}
const BIG="f3f3f3f3-12ab-4def-8abc-0123456789ab";
async function media(owner,asset,knownId=null) {
    const id=knownId || crypto.randomUUID();
    const variants={
        post:[`posts/images/${id}.webp`,"image","image/webp","post"],
        avatar:[`avatars/${id}.webp`,"image","image/webp","avatar"],
        video:[`reels/videos/${id}.mp4`,"video","video/mp4","reel"],
        thumb:[`reels/thumbnails/${id}.webp`,"image","image/webp","reel"]
    };
    const [key,type,mime,purpose]=variants[asset];
    const size=asset==="video" ? 3*1024*1024+123 : id===BIG ? 2*1024*1024+123 : 1024;
    await pool.query(`INSERT INTO media_assets
        (id,owner_account_id,storage_provider,object_key,media_type,mime_type,purpose,
        size_bytes,width,height,status,public_delivery_status)
        VALUES ($1,$2,'r2',$3,$4,$5,$6,$7,720,1280,'ready','pending')`,
        [id,owner.id,key,type,mime,purpose,size]);
    return {id,key,size};
}
function checkHeaders(response) {
    assert.equal(response.headers.get("location"),null,"No signed redirect may be issued");
    assert.match(response.headers.get("cache-control")||"",/no-store/);
    assert.equal(response.headers.get("vary"),"Authorization");
    assert.equal(response.headers.get("x-content-type-options"),"nosniff");
}
test("Stage2H: authenticated moderator R2 previews without transferable URLs",async()=>{
    assert.equal((await pool.query("SELECT current_database() AS db")).rows[0].db,"socialapp_test");
    // DESTRUCTIVE only for the intentionally disposable test database.
    await pool.query("TRUNCATE TABLE accounts CASCADE");
    try {
        const owner=await user("reviewowner");
        const mod=await user("reviewmod");
        const observer=await user("reviewplain");
        await pool.query("UPDATE accounts SET role='moderator' WHERE id=$1",[mod.id]);
        const pic=await media(owner,"post",BIG);
        const avatar=await media(owner,"avatar");
        const video=await media(owner,"video");
        const thumb=await media(owner,"thumb");
        await pool.query("INSERT INTO posts (id,account_id,content,media_id,media_url) VALUES ($1,$2,'Stage2H preview test',$3,'https://basubasa.invalid/test')",[crypto.randomUUID(),owner.id,pic.id]);
        await pool.query("UPDATE normal_profiles SET avatar_media_id=$1 WHERE account_id=$2",[avatar.id,owner.id]);
        await pool.query("INSERT INTO reels (id,account_id,video_media_id,thumbnail_media_id,caption,duration_ms,width,height) VALUES ($1,$2,$3,$4,'Stage2H video preview',8000,720,1280)",[crypto.randomUUID(),owner.id,video.id,thumb.id]);
        const p=`/api/media-review/${pic.id}/preview`;
        const v=`/api/media-review/${video.id}/preview`;
        assert.equal((await req(p)).status,401,"Anonymous denied");
        assert.equal((await req(p,owner.token)).status,403,"Owner is not moderator");
        assert.equal((await req(p,observer.token)).status,403,"Unprivileged account denied");
        const img=await req(p,mod.token);
        assert.equal(img.status,200);
        checkHeaders(img);
        assert.equal(img.headers.get("content-length"),String(pic.size));
        assert.equal((await img.arrayBuffer()).byteLength,pic.size);
        const range=await req(p,mod.token,{headers:{Range:"bytes=100-249"}});
        assert.equal(range.status,206);checkHeaders(range);
        assert.equal((await range.arrayBuffer()).byteLength,150);
        const head=await req(p,mod.token,{method:"HEAD"});
        assert.equal(head.status,200);
        assert.equal(head.headers.get("content-length"),String(pic.size));
        assert.equal((await head.arrayBuffer()).byteLength,0);
        const invalid=await req(p,mod.token,{headers:{Range:"bytes=0-10,12-20"}});
        assert.equal(invalid.status,416);
        const av=await req(`/api/media-review/${avatar.id}/preview`,mod.token);
        assert.equal(av.status,200);checkHeaders(av);
        assert.equal((await av.arrayBuffer()).byteLength,1024);
        const movie=await req(v,mod.token);
        assert.equal(movie.status,206);checkHeaders(movie);
        assert.equal(movie.headers.get("content-range"),`bytes 0-1048575/${video.size}`);
        assert.equal((await movie.arrayBuffer()).byteLength,1048576);
        const seek=await req(v,mod.token,{headers:{Range:"bytes=1048576-"}});
        assert.equal(seek.status,206);
        assert.equal((await seek.arrayBuffer()).byteLength,1048576);
        const thumbRes=await req(`/api/media-review/${thumb.id}/preview`,mod.token);
        assert.equal(thumbRes.status,200);checkHeaders(thumbRes);
        await thumbRes.arrayBuffer();
        await pool.query("UPDATE media_assets SET public_delivery_status='approved' WHERE id=$1",[pic.id]);
        assert.equal((await req(p,mod.token)).status,404,"No preview once review no longer pending");
        await pool.query("UPDATE media_assets SET public_delivery_status='pending' WHERE id=$1",[pic.id]);
        await pool.query("UPDATE accounts SET role=(SELECT role FROM accounts WHERE id=$2) WHERE id=$1",[mod.id,observer.id]);
        assert.equal((await req(p,mod.token)).status,403,"Demoted moderator denied immediately");
        await pool.query("UPDATE accounts SET role='moderator', auth_version=auth_version+1 WHERE id=$1",[mod.id]);
        assert.equal((await req(p,mod.token)).status,401,"Revoked moderator token denied");
        console.log("STAGE2H: MODERATOR-ONLY, IMAGE/VIDEO RANGES, MODERATION CHANGE AND REVOCATION: PASSED");
    } finally {
        await pool.query("TRUNCATE TABLE accounts CASCADE");
        await pool.end();
    }
});
