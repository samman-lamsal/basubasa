"use strict";
// WSL-only disposable socialapp_test tests. Never use production data.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const path = require("node:path");
const { Pool } = require("pg");
require("dotenv").config({ path: path.join(__dirname,"..",".env.test"), override:true });
assert.equal(process.env.NODE_ENV,"test");
assert.equal(process.env.DB_NAME,"socialapp_test");
assert.equal(process.env.DB_HOST,"/var/run/postgresql");
assert.equal(process.env.DB_USER,"samman");
const pool = new Pool({ host:"/var/run/postgresql",user:"samman",database:"socialapp_test" });
const BASE = "http://127.0.0.1:3001";
async function api(route,method="GET",body,token) {
    const headers={};
    if (body!==undefined) headers["Content-Type"]="application/json";
    if (token) headers.Authorization=`Bearer ${token}`;
    const response=await fetch(BASE+route,{method,headers,...(body===undefined?{}:{body:JSON.stringify(body)})});
    return { code:response.status, body:await response.json().catch(()=>null) };
}
function expect(response,status) {
    assert.equal(response.code,status,`Expected ${status}, got ${response.code}: ${JSON.stringify(response.body)}`);
}
async function make(label) {
    const username=label+crypto.randomBytes(6).toString("hex");
    const email=username+"@basubasa.invalid";
    const password="BasubasaPostPrivacy123!";
    const reg=await api("/api/auth/register","POST",{accountType:"normal",username,displayName:label,email,password});
    expect(reg,201);
    const id=reg.body.account.id;
    assert.equal((await pool.query("UPDATE accounts SET email_verified_at=NOW() WHERE id=$1",[id])).rowCount,1);
    const sign=await api("/api/auth/login","POST",{email,password});
    expect(sign,200);
    return {id,username,token:sign.body.accessToken};
}
function ids(list) {return (list||[]).map(x=>x.id);}
test("private posts: feeds, direct links, search, comments, reactions, saved and follow approval",async()=>{
    assert.equal((await pool.query("SELECT current_database() AS name")).rows[0].name,"socialapp_test");
    await pool.query("TRUNCATE TABLE accounts CASCADE");
    try {
        const owner=await make("privpost");
        const outsider=await make("otherpost");
        const viewer=await make("memberpost");
        const secret="unlistedsecure"+crypto.randomBytes(5).toString("hex");
        const created=await api("/api/posts","POST",{content:secret},owner.token);
        expect(created,201);
        const postId=created.body.post.id;
        const publicPost=await api("/api/posts","POST",{content:"Visible public announcement"},outsider.token);
        expect(publicPost,201);
        await pool.query("UPDATE normal_profiles SET is_private=TRUE WHERE account_id=$1",[owner.id]);
        expect(await api(`/api/posts/${postId}`),404);
        expect(await api(`/api/posts/${postId}`,"GET",undefined,viewer.token),404);
        expect(await api(`/api/posts/${postId}`,"GET",undefined,owner.token),200);
        const feed=await api("/api/posts"); expect(feed,200);
        assert.ok(!ids(feed.body.posts).includes(postId));
        assert.ok(ids(feed.body.posts).includes(publicPost.body.post.id));
        const userFeed=await api("/api/posts","GET",undefined,viewer.token);expect(userFeed,200);
        assert.ok(!ids(userFeed.body.posts).includes(postId));
        const search=await api(`/api/search?q=${encodeURIComponent(secret)}`);expect(search,200);
        assert.ok(!ids(search.body.posts).includes(postId));
        const profile=await api(`/api/profiles/${owner.username}`);expect(profile,200);
        assert.equal(profile.body.profile.isPrivate,true);
        const wall=await api(`/api/profiles/${owner.username}/posts`);expect(wall,200);
        assert.ok(!ids(wall.body.posts).includes(postId));
        const ownerWall=await api(`/api/profiles/${owner.username}/posts`,"GET",undefined,owner.token);expect(ownerWall,200);
        assert.ok(ids(ownerWall.body.posts).includes(postId));
        expect(await api(`/api/comments/${postId}`),404);
        expect(await api("/api/comments","POST",{postId,content:"secret reply"},viewer.token),404);
        expect(await api(`/api/reactions/${postId}`),404);
        expect(await api("/api/reactions","POST",{postId,reaction:"like"},viewer.token),404);
        expect(await api(`/api/saved/${postId}`,"POST",undefined,viewer.token),404);
        expect(await api(`/api/saved/${postId}/status`,"GET",undefined,viewer.token),404);
        console.log("PRIVATE POST OUTSIDER ROUTES: BLOCKED");
        const requested=await api(`/api/follows/${owner.id}`,"POST",{},viewer.token);expect(requested,200);
        assert.equal(requested.body.requested,true);
        expect(await api(`/api/posts/${postId}`,"GET",undefined,viewer.token),404);
        const accepted=await api(`/api/follows/requests/${viewer.id}/accept`,"POST",{},owner.token);expect(accepted,200);
        expect(await api(`/api/posts/${postId}`,"GET",undefined,viewer.token),200);
        const joinedFeed=await api("/api/posts","GET",undefined,viewer.token);expect(joinedFeed,200);
        assert.ok(ids(joinedFeed.body.posts).includes(postId));
        expect(await api(`/api/comments/${postId}`,"GET",undefined,viewer.token),200);
        expect(await api("/api/comments","POST",{postId,content:"Approved reply"},viewer.token),201);
        expect(await api("/api/reactions","POST",{postId,reaction:"like"},viewer.token),200);
        expect(await api(`/api/saved/${postId}`,"POST",undefined,viewer.token),200);
        const savedBefore=await api("/api/saved","GET",undefined,viewer.token);expect(savedBefore,200);
        assert.ok(ids(savedBefore.body.posts).includes(postId));
        expect(await api(`/api/follows/${owner.id}`,"DELETE",undefined,viewer.token),200);
        expect(await api(`/api/posts/${postId}`,"GET",undefined,viewer.token),404);
        const savedAfter=await api("/api/saved","GET",undefined,viewer.token);expect(savedAfter,200);
        assert.ok(!ids(savedAfter.body.posts).includes(postId));
        const publicUnchanged=await api(`/api/posts/${publicPost.body.post.id}`);expect(publicUnchanged,200);
        console.log("APPROVED FOLLOWER ACCESS / REVOKED ACCESS / PUBLIC POSTS: PASSED");
    } finally {
        await pool.query("TRUNCATE TABLE accounts CASCADE");
        await pool.end();
    }
});
