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
async function api(route,token,method="GET",body){
 const response=await fetch(BASE+route,{method,headers:{...(token?{Authorization:`Bearer ${token}`}:{}) ,
  ...(body===undefined?{}:{"Content-Type":"application/json"})},
  ...(body===undefined?{}:{body:JSON.stringify(body)})});
 const bytes=Buffer.from(await response.arrayBuffer());let json=null;
 try{json=JSON.parse(bytes.toString("utf8"));}catch{}
 return {status:response.status,body:json,headers:response.headers,size:bytes.length};
}
function expectStatus(r,n=200){assert.equal(r.status,n,`Expected HTTP ${n}, received ${r.status}`);return r.body;}
async function make(tag){
 const username=tag+crypto.randomBytes(5).toString("hex"),email=username+"@basubasa.invalid",password="BasubasaFastTrackTest2026!";
 const registered=expectStatus(await api("/api/auth/register",null,"POST",{accountType:"normal",username,email,password,displayName:tag}),201);
 await pool.query("UPDATE accounts SET email_verified_at=NOW() WHERE id=$1",[registered.account.id]);
 const token=expectStatus(await api("/api/auth/login",null,"POST",{email,password})).accessToken;
 return {id:registered.account.id,token};
}
async function pendingImage(owner, safetyState="clear"){
 const id=crypto.randomUUID();
 await pool.query(`INSERT INTO media_assets
 (id,owner_account_id,storage_provider,object_key,media_type,purpose,mime_type,size_bytes,width,height,status,public_delivery_status)
 VALUES ($1,$2,'r2',$3,'image','post','image/webp',2621440,1280,720,'ready','pending')`,[id,owner.id,`posts/images/${id}.webp`]);
 if(safetyState !== "queued") {
  const r=await pool.query(`UPDATE media_safety_jobs SET status=$2,
      model_provider='openai', result_summary=$3::jsonb,
      completed_at=NOW(), last_error_code=NULL, lease_expires_at=NULL,updated_at=NOW()
      WHERE media_id=$1`,[id,safetyState,JSON.stringify({flagged:safetyState!=="clear",triggered_categories:safetyState==="clear"?[]:["unsafe"]})]);
  assert.equal(r.rowCount,1);
 }
 return id;
}
test("FastTrack: image Stories require AI clear but not manual preapproval; Highlights protect expiry", async()=>{
 assert.equal((await pool.query("SELECT current_database() AS n")).rows[0].n,"socialapp_test");
 await pool.query("TRUNCATE TABLE accounts CASCADE");
 try {
  const owner=await make("ftowner"),stranger=await make("ftstranger");
  const waiting=await pendingImage(owner,"queued");
  expectStatus(await api("/api/stories",owner.token,"POST",{mediaId:waiting}),422);
  const flagged=await pendingImage(owner,"review");
  expectStatus(await api("/api/stories",owner.token,"POST",{mediaId:flagged}),422);
  const rejected=await pendingImage(owner);
  await pool.query("UPDATE media_assets SET public_delivery_status='rejected' WHERE id=$1",[rejected]);
  expectStatus(await api("/api/stories",owner.token,"POST",{mediaId:rejected}),422);
  const eligible=await pendingImage(owner);
  expectStatus(await api("/api/stories",stranger.token,"POST",{mediaId:eligible}),422);
  const story=expectStatus(await api("/api/stories",owner.token,"POST",{mediaId:eligible,caption:"Auto-clear Story"}),201).story;
  const status=(await pool.query('SELECT public_delivery_status FROM media_assets WHERE id=$1',[eligible])).rows[0].public_delivery_status;
  assert.equal(status,"pending","Story media must NOT receive public-delivery approval");
  expectStatus(await api(`/api/stories/${story.id}`,stranger.token),200);
  expectStatus(await api(`/api/stories/${story.id}/media`,stranger.token),200);
  const listing=expectStatus(await api(`/api/stories/users/${owner.id}`,stranger.token),200);
  assert.equal(listing.stories.length,1);
  await pool.query('UPDATE normal_profiles SET is_private=true WHERE account_id=$1',[owner.id]);
  expectStatus(await api(`/api/stories/${story.id}/media`,stranger.token),404);
  const highlight=expectStatus(await api('/api/highlights',owner.token,'POST',{title:'Saved'}),201).highlight;
  expectStatus(await api(`/api/highlights/${highlight.id}/items`,owner.token,'POST',{storyId:story.id}),201);
  await pool.query("UPDATE stories SET created_at=NOW()-INTERVAL '48 hours',expires_at=NOW()-INTERVAL '24 hours' WHERE id=$1",[story.id]);
  expectStatus(await api(`/api/stories/${story.id}`,owner.token),404);
  const h=expectStatus(await api(`/api/highlights/${highlight.id}`,owner.token));
  assert.equal(h.highlight.items.length,1);
  // A later unsafe scan must revoke read access immediately, even from a Highlight.
  await pool.query(`UPDATE media_safety_jobs SET status='review',result_summary='{"flagged":true,"triggered_categories":["unsafe"]}'::jsonb
   WHERE media_id=$1`,[eligible]);
  const hidden=expectStatus(await api(`/api/highlights/${highlight.id}`,owner.token));
  assert.equal(hidden.highlight.items.length,0);
  console.log('FASTTRACK STORY AUTO-CLEAR: PENDING/FLAGGED/REJECTED DENIED, PRIVACY/EXPIRY/HIGHLIGHT/REVOCATION PASSED');
 }finally{await pool.query('TRUNCATE TABLE accounts CASCADE');await pool.end();}
});
