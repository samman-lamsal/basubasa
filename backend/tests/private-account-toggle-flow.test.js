"use strict";
// Destructive only to synthetic users in disposable socialapp_test.
const {test}=require("node:test");
const assert=require("node:assert/strict");
const crypto=require("node:crypto");
const path=require("node:path");
const {Pool}=require("pg");
require("dotenv").config({path:path.join(__dirname,"..",".env.test"),override:true});
for(const [key,value] of Object.entries({NODE_ENV:"test",DB_NAME:"socialapp_test",DB_HOST:"/var/run/postgresql",DB_USER:"samman"})) {
  assert.equal(process.env[key],value);
}
const pool=new Pool({host:"/var/run/postgresql",user:"samman",database:"socialapp_test"});
const BASE="http://127.0.0.1:3001";
async function api(route, method="GET",data,token) {
 const headers={...(token?{Authorization:`Bearer ${token}`}:{})};
 if(data!==undefined)headers["Content-Type"]="application/json";
 const res=await fetch(BASE+route,{method,headers,...(data===undefined?{}:{body:JSON.stringify(data)})});
 return {status:res.status,body:await res.json().catch(()=>null)};
}
function hasStatus(r,n) {assert.equal(r.status,n,`${n} expected, got ${r.status}: ${JSON.stringify(r.body)}`);}
async function createUser(prefix) {
 const name=prefix+crypto.randomBytes(6).toString("hex");
 const email=`${name}@basubasa.invalid`,password="BasubasaPrivateSwitch123!";
 const reg=await api("/api/auth/register","POST",{accountType:"normal",username:name,displayName:prefix,email,password});
 hasStatus(reg,201);
 const id=reg.body.account.id;
 const verified=await pool.query("UPDATE accounts SET email_verified_at=NOW() WHERE id=$1",[id]);
 assert.equal(verified.rowCount,1);
 const login=await api("/api/auth/login","POST",{email,password});hasStatus(login,200);
 return {id,name,token:login.body.accessToken};
}
test("privacy setting: private/public switch, follow request and follower-list access",async()=>{
 assert.equal((await pool.query("SELECT current_database() AS db")).rows[0].db,"socialapp_test");
 await pool.query("TRUNCATE TABLE accounts CASCADE");
 try {
  const owner=await createUser("owner");
  const pending=await createUser("pending");
  const follower=await createUser("follower");
  const blocked=await createUser("blocked");
  hasStatus(await api("/api/account-settings/privacy"),401);
  const before=await api("/api/account-settings/privacy","GET",undefined,owner.token);
  hasStatus(before,200);assert.equal(before.body.isPrivate,false);
  assert.equal(before.body.privateModeAvailable,true);
  hasStatus(await api("/api/account-settings/privacy","PATCH",{isPrivate:"true"},owner.token),400);
  const initial=await api(`/api/follows/${owner.id}`,"POST",{},follower.token);
  hasStatus(initial,200);assert.equal(initial.body.following,true);
  const listPublic=await api(`/api/follows/${owner.id}/followers`);
  hasStatus(listPublic,200);assert.equal(listPublic.body.followers.length,1);
  hasStatus(await api(`/api/follows/${owner.id}/following`),200);
  const post=await api("/api/posts","POST",{content:"This post must be private"},owner.token);
  hasStatus(post,201);const postId=post.body.post.id;
  hasStatus(await api(`/api/posts/${postId}`),200);
  const turnedPrivate=await api("/api/account-settings/privacy","PATCH",{isPrivate:true},owner.token);
  hasStatus(turnedPrivate,200);assert.equal(turnedPrivate.body.isPrivate,true);
  hasStatus(await api(`/api/posts/${postId}`),404);
  hasStatus(await api(`/api/posts/${postId}`,"GET",undefined,follower.token),200);
  for(const route of [`/api/follows/${owner.id}/followers`,`/api/follows/${owner.id}/following`]) {
    hasStatus(await api(route),404);
    hasStatus(await api(route,"GET",undefined,pending.token),404);
    hasStatus(await api(route,"GET",undefined,owner.token),200);
    hasStatus(await api(route,"GET",undefined,follower.token),200);
  }
  const requested=await api(`/api/follows/${owner.id}`,"POST",{},pending.token);
  hasStatus(requested,200);assert.equal(requested.body.requested,true);
  hasStatus(await api(`/api/posts/${postId}`,"GET",undefined,pending.token),404);
  hasStatus(await api(`/api/follows/${owner.id}/followers`,"GET",undefined,pending.token),404);
  const accepted=await api(`/api/follows/requests/${pending.id}/accept`,"POST",{},owner.token);
  hasStatus(accepted,200);assert.equal(accepted.body.following,true);
  hasStatus(await api(`/api/posts/${postId}`,"GET",undefined,pending.token),200);
  hasStatus(await api(`/api/follows/${owner.id}/followers`,"GET",undefined,pending.token),200);
  hasStatus(await api(`/api/follows/${owner.id}`,"DELETE",undefined,pending.token),200);
  hasStatus(await api(`/api/posts/${postId}`,"GET",undefined,pending.token),404);
  hasStatus(await api(`/api/follows/${owner.id}/following`,"GET",undefined,pending.token),404);
  hasStatus(await api(`/api/blocks`,"POST",{accountId:blocked.id},owner.token),200);
  hasStatus(await api(`/api/follows/${owner.id}/followers`,"GET",undefined,blocked.token),404);
  // A private->public switch cancels requests instead of silently approving them.
  const newPending=await api(`/api/follows/${owner.id}`,"POST",{},pending.token);
  hasStatus(newPending,200);assert.equal(newPending.body.requested,true);
  const turnedPublic=await api("/api/account-settings/privacy","PATCH",{isPrivate:false},owner.token);
  hasStatus(turnedPublic,200);assert.equal(turnedPublic.body.isPrivate,false);
  assert.equal(turnedPublic.body.canceledRequests,1);
  const noRequest=await api(`/api/follows/${owner.id}/status`,"GET",undefined,pending.token);
  hasStatus(noRequest,200);assert.equal(noRequest.body.requested,false);
  hasStatus(await api(`/api/posts/${postId}`),200);
  hasStatus(await api(`/api/follows/${owner.id}/followers`),200);
  hasStatus(await api(`/api/follows/${owner.id}/followers`,"GET",undefined,blocked.token),404);
  const confirmed=await api("/api/account-settings/privacy","GET",undefined,owner.token);
  hasStatus(confirmed,200);assert.equal(confirmed.body.isPrivate,false);
  console.log("TOGGLE PUBLIC -> PRIVATE -> PUBLIC: PASSED");
  console.log("PRE-EXISTING FOLLOWER / PENDING / APPROVED / REVOKED: PASSED");
  console.log("PRIVATE FOLLOWER/FOLLOWING LISTS AND BLOCK: PASSED");
 }finally {
   await pool.query("TRUNCATE TABLE accounts CASCADE");
   await pool.end();
 }
});
