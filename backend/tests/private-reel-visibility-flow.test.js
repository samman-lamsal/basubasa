"use strict";
// WSL-only. Mutates DISPOSABLE socialapp_test accounts, never staging or production.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const path = require("node:path");
const { Pool } = require("pg");
require("dotenv").config({path:path.join(__dirname,"..",".env.test"),override:true});
for(const [k,v] of Object.entries({NODE_ENV:"test",DB_NAME:"socialapp_test",DB_HOST:"/var/run/postgresql",DB_USER:"samman"})) assert.equal(process.env[k],v);
const pool = new Pool({host:"/var/run/postgresql",user:"samman",database:"socialapp_test"});
const BASE="http://127.0.0.1:3001";
async function api(route,method="GET",body,token) {
    const headers={};
    if(body!==undefined) headers["Content-Type"]="application/json";
    if(token) headers.Authorization=`Bearer ${token}`;
    const response=await fetch(BASE+route,{method,headers,...(body===undefined?{}:{body:JSON.stringify(body)})});
    return {code:response.status,body:await response.json().catch(()=>null)};
}
function expect(result,code) {assert.equal(result.code,code,`Expected ${code}, got ${result.code}: ${JSON.stringify(result.body)}`);}
async function user(prefix) {
    const username=prefix+crypto.randomBytes(6).toString("hex");
    const email=`${username}@basubasa.invalid`;
    const password="BasubasaPrivateReels123!";
    const registered=await api("/api/auth/register","POST",{accountType:"normal",username,displayName:prefix,email,password});
    expect(registered,201);
    const id=registered.body.account.id;
    await pool.query("UPDATE accounts SET email_verified_at=NOW() WHERE id=$1",[id]);
    const login=await api("/api/auth/login","POST",{email,password});
    expect(login,200);
    return {id,username,token:login.body.accessToken};
}
async function createReel(owner,caption) {
    const reel=crypto.randomUUID();
    const video=crypto.randomUUID();
    const thumb=crypto.randomUUID();
    for(const [id,type,key,mime,width,height] of [
        [video,"video",`reels/videos/${video}.mp4`,"video/mp4",720,1280],
        [thumb,"image",`reels/thumbnails/${thumb}.webp`,"image/webp",360,640]
    ]) {
        const inserted=await pool.query(
            `INSERT INTO media_assets
             (id,owner_account_id,storage_provider,object_key,media_type,purpose,mime_type,size_bytes,width,height,status,public_delivery_status,public_delivery_approved_at)
             VALUES ($1,$2,'local',$3,$4,'reel',$5,1024,$6,$7,'ready','approved',NOW())`,
            [id,owner.id,key,type,mime,width,height]
        );
        assert.equal(inserted.rowCount,1);
    }
    await pool.query(
        `INSERT INTO reels (id,account_id,video_media_id,thumbnail_media_id,caption,duration_ms,width,height)
         VALUES ($1,$2,$3,$4,$5,8000,720,1280)`,
        [reel,owner.id,video,thumb,caption]
    );
    return reel;
}
function ids(list) {return (list||[]).map(x=>x.id);}
test("private reels: feed, detail, comment reads, interactions and follow approval",async()=>{
    assert.equal((await pool.query("SELECT current_database() AS name")).rows[0].name,"socialapp_test");
    await pool.query("TRUNCATE TABLE accounts CASCADE");
    try {
        const owner=await user("reelowner");
        const visitor=await user("reelguest");
        const publicOwner=await user("reelpublic");
        const id=await createReel(owner,"private reel sample");
        const publicId=await createReel(publicOwner,"public reel sample");
        expect(await api(`/api/reels/${id}`),200);
        expect(await api(`/api/reels/${id}/comments`),200);
        await pool.query("UPDATE normal_profiles SET is_private=TRUE WHERE account_id=$1",[owner.id]);
        expect(await api(`/api/reels/${id}`),404);
        expect(await api(`/api/reels/${id}`,"GET",undefined,visitor.token),404);
        const publicFeed=await api("/api/reels");expect(publicFeed,200);
        assert.ok(!ids(publicFeed.body.reels).includes(id));
        assert.ok(ids(publicFeed.body.reels).includes(publicId));
        const guestFeed=await api("/api/reels","GET",undefined,visitor.token);expect(guestFeed,200);
        assert.ok(!ids(guestFeed.body.reels).includes(id));
        expect(await api(`/api/reels/${id}/comments`),404);
        expect(await api(`/api/reels/${id}/comments`,"GET",undefined,visitor.token),404);
        expect(await api(`/api/reels/${id}/reaction`,"PUT",{reaction:"like"},visitor.token),404);
        expect(await api(`/api/reels/${id}/save`,"POST",{},visitor.token),404);
        expect(await api(`/api/reels/${id}/comments`,"POST",{content:"unauthorized"},visitor.token),404);
        expect(await api(`/api/reels/${id}`,"GET",undefined,owner.token),200);
        expect(await api(`/api/reels/${id}/comments`,"GET",undefined,owner.token),200);
        console.log("PRIVATE REEL DIRECT, FEED, COMMENTS AND INTERACTIONS: BLOCKED");
        const requested=await api(`/api/follows/${owner.id}`,"POST",{},visitor.token);expect(requested,200);
        assert.equal(requested.body.requested,true);
        expect(await api(`/api/reels/${id}`,"GET",undefined,visitor.token),404);
        expect(await api(`/api/follows/requests/${visitor.id}/accept`,"POST",{},owner.token),200);
        expect(await api(`/api/reels/${id}`,"GET",undefined,visitor.token),200);
        expect(await api(`/api/reels/${id}/comments`,"GET",undefined,visitor.token),200);
        const followerFeed=await api("/api/reels","GET",undefined,visitor.token);expect(followerFeed,200);
        assert.ok(ids(followerFeed.body.reels).includes(id));
        expect(await api(`/api/reels/${id}/reaction`,"PUT",{reaction:"like"},visitor.token),200);
        expect(await api(`/api/reels/${id}/save`,"POST",{},visitor.token),200);
        const c=await api(`/api/reels/${id}/comments`,"POST",{content:"approved reply"},visitor.token);
        assert.ok(c.code===200||c.code===201,`Expected successful comment, got ${c.code}`);
        expect(await api(`/api/follows/${owner.id}`,"DELETE",undefined,visitor.token),200);
        expect(await api(`/api/reels/${id}`,"GET",undefined,visitor.token),404);
        expect(await api(`/api/reels/${id}/comments`,"GET",undefined,visitor.token),404);
        expect(await api(`/api/reels/${id}/reaction`,"PUT",{reaction:"dislike"},visitor.token),404);
        expect(await api(`/api/reels/${id}/save`,"POST",{},visitor.token),404);
        expect(await api(`/api/reels/${publicId}`),200);
        console.log("FOLLOW APPROVAL, INTERACTIONS, REVOCATION AND PUBLIC REEL: PASSED");
    } finally {
        await pool.query("TRUNCATE TABLE accounts CASCADE");
        await pool.end();
    }
});
