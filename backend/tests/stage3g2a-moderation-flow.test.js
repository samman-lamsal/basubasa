"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const path = require("node:path");
const { Pool } = require("pg");
require("dotenv").config({path:path.join(__dirname,"..",".env.test"),override:true,quiet:true});
for (const [k,v] of Object.entries({NODE_ENV:"test",DB_NAME:"socialapp_test",DB_HOST:"/var/run/postgresql",DB_USER:"samman",BASUBASA_PUBLIC_R2_DELIVERY:"0",BASUBASA_STORY_MEDIA_REVIEW_ENABLED:"1"})) {
 assert.equal(process.env[k],v);
}
if(process.env.R2_ACCESS_KEY_ID||process.env.R2_SECRET_ACCESS_KEY) throw Error("Real R2 credentials not allowed");
const db=new Pool({host:process.env.DB_HOST,port:Number(process.env.DB_PORT||5432),database:process.env.DB_NAME,user:process.env.DB_USER,password:process.env.DB_PASSWORD});
const BASE="http://127.0.0.1:3001";
async function api(route,token,method="GET",body,headers={}){
 const response=await fetch(BASE+route,{method,headers:{...(token?{Authorization:`Bearer ${token}`}:{}) ,...(body===undefined?{}:{"Content-Type":"application/json"}),...headers},...(body===undefined?{}:{body:JSON.stringify(body)})});
 const raw=Buffer.from(await response.arrayBuffer());let data=null;
 try{data=JSON.parse(raw.toString("utf8"));}catch{}
 return {status:response.status,body:data,bytes:raw.length,headers:response.headers};
}
function status(r,code=200){assert.equal(r.status,code,JSON.stringify(r.body));return r.body;}
async function account(tag){
 const username=tag+crypto.randomBytes(6).toString("hex"),email=username+"@basubasa.invalid",password="Stage3G2A-Testing-Password-4422!";
 const registered=status(await api("/api/auth/register",null,"POST",{accountType:"normal",username,email,password,displayName:tag}),201);
 await db.query("UPDATE accounts SET email_verified_at=NOW() WHERE id=$1",[registered.account.id]);
 const token=status(await api("/api/auth/login",null,"POST",{email,password})).accessToken;
 return {id:registered.account.id,token};
}
async function pendingMedia(owner){
 const id=crypto.randomUUID();
 await db.query(`INSERT INTO media_assets(id,owner_account_id,storage_provider,object_key,media_type,purpose,mime_type,size_bytes,width,height,status,public_delivery_status)
 VALUES($1,$2,'r2',$3,'video','story','video/mp4',5242880,720,1280,'ready','pending')`,[id,owner.id,`reels/videos/${id}.mp4`]);
 await db.query(`INSERT INTO public.story_video_uploads(media_id,owner_account_id,duration_ms,width,height)
 VALUES($1,$2,15000,720,1280)`,[id,owner.id]);
 return id;
}
test("Stage3G2A: reserved Story video enters review only after scan, needs human approval and can be revoked", async()=>{
 assert.equal((await db.query("SELECT current_database() AS db")).rows[0].db,"socialapp_test");
 await db.query("TRUNCATE TABLE accounts CASCADE");
 try{
  const owner=await account("g2aowner"),moderator=await account("g2amod"),outsider=await account("g2aother");
  await db.query("UPDATE accounts SET role='moderator' WHERE id=$1",[moderator.id]);
  const mid=await pendingMedia(owner);
  // Assert the actual worker SQL accepts the reserved Story candidate;
  // use EXPLAIN only, never claim/scan, call moderation AI or mutate the job.
  const workerDb=require("../db");
  const originalWorkerQuery=workerDb.query;
  let claimSQL=null, recoverySQL=null;
  try {
    workerDb.query=async function(sql,...args){
      if(typeof sql==="string" && sql.includes("WITH exhausted AS")){
        recoverySQL=sql;
        assert.deepEqual(args[0],["video",25]);
        return {rowCount:0,rows:[]};
      }
      if(typeof sql==="string" && sql.includes("WITH picked AS")){
        claimSQL=sql;return {rows:[]};
      }
      throw Error("Unexpected worker query in no-claim SQL probe");
    };
    const {runOne}=require("../services/mediaSafetyVideoWorker");
    assert.equal(await runOne(),false);
  }finally{workerDb.query=originalWorkerQuery;}
  assert.ok(recoverySQL && recoverySQL.includes("FOR UPDATE OF j SKIP LOCKED"));
  assert.ok(claimSQL && claimSQL.includes("m.purpose = 'story'"));
  await db.query("EXPLAIN "+claimSQL);
  const before=status(await api("/api/media-review/queue",moderator.token));
  assert.equal(before.media.some(x=>x.id===mid),false,"unscanned video must not reach human queue");
  status(await api(`/api/media-review/${mid}/approve`,moderator.token,"POST"),409);
  status(await api("/api/media-review/queue",owner.token),403);
  const eligible=await db.query(`SELECT ${require("../services/storyReviewEligibility").pendingStoryVideoSQL} AS eligible FROM media_assets m WHERE m.id=$1`,[mid]);
  assert.equal(eligible.rows[0].eligible,true);
  const scan=await db.query(`UPDATE media_safety_jobs SET status='review',model_provider='openai',result_summary=$2::jsonb,
 completed_at=NOW(),last_error_code=NULL,lease_expires_at=NULL,updated_at=NOW() WHERE media_id=$1`,
 [mid,JSON.stringify({scan_type:"sampled_video_frames",frames_scanned:12,review_frame_numbers:[],further_review_required:true})]);
  assert.equal(scan.rowCount,1);
  const after=status(await api("/api/media-review/queue",moderator.token));
  assert.equal(after.media.some(x=>x.id===mid),true,"safe scanned video must appear in queue");
  const preview=await api(`/api/media-review/${mid}/preview`,moderator.token,"GET",undefined,{Range:"bytes=100-199"});
  status(preview,206);assert.equal(preview.bytes,100);
  status(await api(`/api/media-review/${mid}/preview`,owner.token),403);
  const approved=status(await api(`/api/media-review/${mid}/approve`,moderator.token,"POST"));
  assert.equal(approved.approved,true);
  const storyId=(await db.query(`INSERT INTO stories(account_id,media_id,caption,duration_ms)
 VALUES($1,$2,'Moderated Story',15000) RETURNING id`,[owner.id,mid])).rows[0].id;
  status(await api(`/api/stories/${storyId}`,outsider.token));
  status(await api(`/api/stories/${storyId}/media`,outsider.token),206);
  status(await api(`/api/media-review/${mid}/revoke`,moderator.token,"POST",{note:"Test revocation"}));
  status(await api(`/api/stories/${storyId}/media`,outsider.token),404);
  const revoked=(await db.query("SELECT public_delivery_status FROM media_assets WHERE id=$1",[mid])).rows[0];
  assert.equal(revoked.public_delivery_status,"revoked");
  console.log("STAGE3G2A REVIEW QUEUE, AI SCAN GATE, MANUAL APPROVAL, AUTHENTICATED PREVIEW, REVOCATION: PASSED");
 }finally{
  await db.query("TRUNCATE TABLE accounts CASCADE");
  await db.end();
 }
});
