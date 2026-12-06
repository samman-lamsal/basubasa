"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const crypto=require("node:crypto");
const path=require("node:path");
const {Pool}=require("pg");
require("dotenv").config({path:path.join(__dirname,"..",".env.test"),override:true});
for (const [key,value] of Object.entries({
    NODE_ENV:"test",DB_NAME:"socialapp_test",DB_HOST:"/var/run/postgresql",DB_USER:"samman",
    BASUBASA_R2_FIRST:"0", BASUBASA_PUBLIC_R2_DELIVERY:"0"
})) assert.equal(process.env[key],value,`Unsafe test configuration: ${key}`);
const pool=new Pool({host:"/var/run/postgresql",user:"samman",database:"socialapp_test"});
const base="http://127.0.0.1:3001";
async function request(url,token,extra={}) {
    const {headers={},...rest}=extra;
    return fetch(base+url,{...rest,headers:{...(token?{Authorization:`Bearer ${token}`}:{}) ,...headers},redirect:"manual"});
}
async function j(url,method,body,token) {
    const res=await request(url,token,{method,headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
    return {status:res.status,data:await res.json().catch(()=>null)};
}
async function makeUser(prefix) {
    const username=prefix+crypto.randomBytes(5).toString("hex");
    const email=username+"@basubasa.invalid";
    const password="BasubasaOwnerPreview123!";
    const reg=await j("/api/auth/register","POST",{accountType:"normal",username,email,password,displayName:prefix});
    assert.equal(reg.status,201,JSON.stringify(reg.data));
    const id=reg.data.account.id;
    await pool.query("UPDATE accounts SET email_verified_at=NOW() WHERE id=$1",[id]);
    const login=await j("/api/auth/login","POST",{email,password});
    assert.equal(login.status,200,JSON.stringify(login.data));
    return {id,token:login.data.accessToken};
}
const LARGE_ID="f2f2f2f2-12ab-4def-8abc-0123456789ab";
async function makeMedia(owner,asset,knownId=null) {
    const id=knownId || crypto.randomUUID();
    const parts={
        post:[`posts/images/${id}.webp`,"image","image/webp","post"],
        avatar:[`avatars/${id}.webp`,"image","image/webp","avatar"],
        video:[`reels/videos/${id}.mp4`,"video","video/mp4","reel"],
        thumb:[`reels/thumbnails/${id}.webp`,"image","image/webp","reel"]
    }[asset];
    const size=asset==="video" ? 3*1024*1024+123 : id===LARGE_ID ? 2*1024*1024+123 : 1024;
    await pool.query(`INSERT INTO media_assets
        (id,owner_account_id,storage_provider,object_key,media_type,mime_type,purpose,
        size_bytes,width,height,status,public_delivery_status)
        VALUES ($1,$2,'r2',$3,$4,$5,$6,$7,720,1280,'ready','pending')`,
        [id,owner.id,parts[0],parts[1],parts[2],parts[3],size]);
    return {id,key:parts[0],size};
}
const noRedirect = response => {
    assert.equal(response.headers.get("location"),null,"No reusable cloud URL should be exposed");
    assert.match(response.headers.get("cache-control") || "",/no-store/);
    assert.equal(response.headers.get("vary"),"Authorization");
};
test("Stage2G: owner-only pending R2 preview uses authenticated streams, no signed redirects",async()=>{
    assert.equal((await pool.query("SELECT current_database() AS db")).rows[0].db,"socialapp_test");
    // WARNING: disposable test database only.
    await pool.query("TRUNCATE TABLE accounts CASCADE");
    try {
        const owner=await makeUser("previewowner");
        const outsider=await makeUser("previewother");
        const pending=await makeMedia(owner,"post",LARGE_ID);
        const avatar=await makeMedia(owner,"avatar");
        const video=await makeMedia(owner,"video");
        await pool.query("UPDATE normal_profiles SET is_private=TRUE WHERE account_id=$1",[owner.id]);
        const p=`/api/media/r2/${pending.id}`;
        assert.equal((await request(p)).status,401,"Anonymous visitors cannot open owner previews");
        assert.equal((await request(p,outsider.token)).status,404,"Other accounts cannot open owner previews");
        const image=await request(p,owner.token);
        assert.equal(image.status,200,"Pending image is visible only to owner");
        noRedirect(image);
        assert.equal(image.headers.get("content-type"),"image/webp");
        assert.equal(image.headers.get("content-length"),String(pending.size));
        assert.equal((await image.arrayBuffer()).byteLength,pending.size);
        const range=await request(p,owner.token,{headers:{Range:"bytes=1048576-"}});
        assert.equal(range.status,206);
        assert.equal((await range.arrayBuffer()).byteLength,pending.size-1048576);
        const head=await request(p,owner.token,{method:"HEAD"});
        assert.equal(head.status,200);assert.equal(head.headers.get("content-length"),String(pending.size));
        const invalid=await request(p,owner.token,{headers:{Range:"bytes=0-10,12-20"}});
        assert.equal(invalid.status,416);
        const av=await request(`/api/media/r2/${avatar.id}`,owner.token);
        assert.equal(av.status,200);noRedirect(av);assert.equal((await av.arrayBuffer()).byteLength,1024);
        const movie=await request(`/api/media/r2/${video.id}`,owner.token);
        assert.equal(movie.status,206);noRedirect(movie);
        assert.equal(movie.headers.get("content-range"),`bytes 0-1048575/${video.size}`);
        assert.equal((await movie.arrayBuffer()).byteLength,1048576);
        const seek=await request(`/api/media/r2/${video.id}`,owner.token,{headers:{Range:"bytes=1048576-"}});
        assert.equal(seek.status,206);
        assert.equal((await seek.arrayBuffer()).byteLength,1048576);
        await pool.query("UPDATE media_assets SET deleted_at=NOW() WHERE id=$1",[pending.id]);
        assert.equal((await request(p,owner.token)).status,404,"Deleted media is immediately denied");
        await pool.query("UPDATE media_assets SET deleted_at=NULL WHERE id=$1",[pending.id]);
        await pool.query("UPDATE accounts SET auth_version=auth_version+1 WHERE id=$1",[owner.id]);
        assert.equal((await request(p,owner.token)).status,401,"Revoked account tokens are denied");
        console.log("STAGE2G OWNER PREVIEW: ANON, NONOWNER, REVOKED SESSION BLOCKED; RANGES AND PENDING: PASSED");
    } finally {
        await pool.query("TRUNCATE TABLE accounts CASCADE");
        await pool.end();
    }
});
