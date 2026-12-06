"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const crypto=require("node:crypto");
const path=require("node:path");
const {Pool}=require("pg");
require("dotenv").config({path:path.join(__dirname,"..",".env.test"),override:true,quiet:true});
for(const [k,v] of Object.entries({NODE_ENV:"test",DB_NAME:"socialapp_test",DB_HOST:"/var/run/postgresql",DB_USER:"samman",BASUBASA_R2_FIRST:"0",BASUBASA_PUBLIC_R2_DELIVERY:"0"})) assert.equal(process.env[k],v);
const pool=new Pool({host:process.env.DB_HOST,port:Number(process.env.DB_PORT||5432),database:"socialapp_test",user:"samman",password:process.env.DB_PASSWORD});
const BASE="http://127.0.0.1:3001";
async function api(route,token,method="GET",body){
 const r=await fetch(BASE+route,{method,headers:{...(token?{Authorization:`Bearer ${token}`}:{}) ,
  ...(body===undefined?{}:{"Content-Type":"application/json"})},
  ...(body===undefined?{}:{body:JSON.stringify(body)})});
 const buf=Buffer.from(await r.arrayBuffer());let json=null;try{json=JSON.parse(buf.toString("utf8"));}catch{}
 return {status:r.status,body:json,size:buf.length,headers:r.headers};
}
function ok(r,status=200){assert.equal(r.status,status,JSON.stringify(r.body));return r.body;}
async function make(tag){
 const username=tag+crypto.randomBytes(5).toString("hex");
 const email=username+"@basubasa.invalid";
 const password="BasubasaStage3DTestPassword2026!";
 const user=ok(await api("/api/auth/register",null,"POST",{accountType:"normal",username,email,password,displayName:tag}),201);
 await pool.query("UPDATE accounts SET email_verified_at=NOW() WHERE id=$1",[user.account.id]);
 const token=ok(await api("/api/auth/login",null,"POST",{email,password})).accessToken;
 return {id:user.account.id,token,email,password};
}
async function imageFixture(owner){
 const id=crypto.randomUUID();
 await pool.query(`INSERT INTO media_assets(id,owner_account_id,storage_provider,object_key,media_type,purpose,mime_type,size_bytes,width,height,status,public_delivery_status,public_delivery_approved_at)
 VALUES ($1,$2,'r2',$3,'image','post','image/webp',2621440,1280,720,'ready','approved',NOW())`,[id,owner.id,`posts/images/${id}.webp`]);
 const safety=await pool.query(`UPDATE media_safety_jobs SET status='clear',model_provider='openai',
  result_summary='{"flagged":false,"triggered_categories":[]}'::jsonb,
  completed_at=NOW(),last_error_code=NULL,lease_expires_at=NULL,updated_at=NOW() WHERE media_id=$1`,[id]);
 assert.equal(safety.rowCount,1);
 await pool.query(`INSERT INTO media_delivery_reviews(id,media_id,reviewer_account_id,decision)
  VALUES($1,$2,$3,'approve')`,[crypto.randomUUID(),id,owner.id]);
 return id;
}
async function deniedSql(q,args,code){
 try{await pool.query(q,args);assert.fail('Expected SQL rejection');}
 catch(e){if(e.code!==code)throw e;}
}
test("Stage3D Highlights: owner CRUD, privacy, retained expiry, moderation, R2, cleanup guards",async()=>{
 assert.equal((await pool.query("SELECT current_database() AS db")).rows[0].db,"socialapp_test");
 await pool.query("TRUNCATE TABLE accounts CASCADE");
 try{
 const owner=await make("d3owner"),follower=await make("d3follow"),outsider=await make("d3outside");
 const id=await imageFixture(owner);
 const story=ok(await api("/api/stories",owner.token,"POST",{mediaId:id,caption:"My permanent memory"}),201).story;
 ok(await api("/api/highlights",null,"POST",{title:"Memories"}),401);
 ok(await api("/api/highlights",owner.token,"POST",{title:"  "}),400);
 const highlight=ok(await api("/api/highlights",owner.token,"POST",{title:" Memories "}),201).highlight;
 assert.equal(highlight.title,"Memories");
 const h=`/api/highlights/${highlight.id}`;
 ok(await api(h,outsider.token));
 assert.equal(ok(await api(`/api/highlights/users/${owner.id}`,outsider.token)).highlights.length,1);
 ok(await api(`${h}/items`,outsider.token,"POST",{storyId:story.id}),404);
 ok(await api(`${h}/items`,owner.token,"POST",{storyId:story.id}),201);
 ok(await api(`${h}/items`,owner.token,"POST",{storyId:story.id}),409);
 let detail=ok(await api(h,outsider.token)).highlight;
 assert.equal(detail.items.length,1);
 assert.equal(detail.items[0].media.transport,"bearer-fetch");
 assert.ok(!JSON.stringify(detail).includes("X-Amz-"));
 const mediaUrl=detail.items[0].media.url;
 const initial=await api(mediaUrl,outsider.token);ok(initial);assert.equal(initial.size,2621440);
 assert.equal(initial.headers.get("content-type"),"image/webp");
 assert.ok(initial.headers.get("cache-control").includes("no-store"));
 ok(await api(mediaUrl,null),401);
 const ranged=await fetch(BASE+mediaUrl,{headers:{Authorization:`Bearer ${outsider.token}`,Range:"bytes=20-119"}});
 assert.equal(ranged.status,206);assert.equal((await ranged.arrayBuffer()).byteLength,100);
 const invalid=await fetch(BASE+mediaUrl,{headers:{Authorization:`Bearer ${outsider.token}`,Range:"bytes=999999999-"}});
 assert.equal(invalid.status,416);
 // Privacy is checked each time for both metadata and bytes.
 await pool.query("UPDATE normal_profiles SET is_private=TRUE WHERE account_id=$1",[owner.id]);
 ok(await api(h,outsider.token),404);
 ok(await api(mediaUrl,outsider.token),404);
 assert.equal(ok(await api(`/api/highlights/users/${owner.id}`,outsider.token)).highlights.length,0);
 await pool.query("INSERT INTO follows(follower_account_id,followed_account_id) VALUES($1,$2)",[follower.id,owner.id]);
 ok(await api(h,follower.token));ok(await api(mediaUrl,follower.token));
 await pool.query("INSERT INTO blocks(blocker_account_id,blocked_account_id) VALUES($1,$2)",[owner.id,follower.id]);
 ok(await api(h,follower.token),404);ok(await api(mediaUrl,follower.token),404);
 await pool.query("DELETE FROM blocks WHERE blocker_account_id=$1 AND blocked_account_id=$2",[owner.id,follower.id]);
 await pool.query("DELETE FROM follows WHERE follower_account_id=$1 AND followed_account_id=$2",[follower.id,owner.id]);
 ok(await api(mediaUrl,follower.token),404);
 // An expired Story is only accessible through the retained Highlight.
 await pool.query(`UPDATE stories SET created_at=NOW()-INTERVAL '48 hours',expires_at=NOW()-INTERVAL '24 hours' WHERE id=$1`,[story.id]);
 ok(await api(`/api/stories/${story.id}`,owner.token),404);
 ok(await api(`/api/stories/${story.id}/media`,owner.token),404);
 detail=ok(await api(h,owner.token)).highlight;assert.equal(detail.items.length,1);
 ok(await api(mediaUrl,owner.token));
 const h2=ok(await api("/api/highlights",owner.token,"POST",{title:"Another"}),201).highlight;
 ok(await api(`/api/highlights/${h2.id}/items`,owner.token,"POST",{storyId:story.id}),404);
 await deniedSql(`INSERT INTO story_highlight_items(highlight_id,story_id,position) VALUES($1,$2,0)`,[h2.id,story.id],"23514");
 // Existing highlights hold media past Story expiry against queue tombstoning.
 await pool.query(`INSERT INTO basubasa_media_cleanup_queue(media_id,eligible_at)
   VALUES($1,NOW()-INTERVAL '2 days') ON CONFLICT(media_id) DO NOTHING`,[id]);
 await deniedSql(`UPDATE basubasa_media_cleanup_queue SET state='tombstoned' WHERE media_id=$1`,[id],"23514");
 // Moderation revocation immediately hides Highlight media.
 await pool.query(`INSERT INTO media_delivery_reviews(id,media_id,reviewer_account_id,decision,created_at)
   VALUES($1,$2,$3,'revoke',NOW()+INTERVAL '1 second')`,[crypto.randomUUID(),id,owner.id]);
 assert.equal(ok(await api(h,owner.token)).highlight.items.length,0);
 ok(await api(mediaUrl,owner.token),404);
 const renamed=ok(await api(h,owner.token,"PATCH",{title:" Renamed "})).highlight;
 assert.equal(renamed.title,"Renamed");
 ok(await api(h,outsider.token,"PATCH",{title:"Stolen"}),404);
 ok(await api(`${h}/items/${story.id}`,owner.token,"DELETE"));
 await pool.query(`UPDATE basubasa_media_cleanup_queue SET state='tombstoned' WHERE media_id=$1`,[id]);
 ok(await api(h,owner.token,"DELETE"));ok(await api(h,owner.token),404);
 assert.equal((await pool.query(`SELECT COUNT(*)::int n FROM story_highlight_items WHERE highlight_id=$1`,[highlight.id])).rows[0].n,0);
 // Session invalidation is checked before routing.
 ok(await api(`/api/highlights/users/${owner.id}`,owner.token));
 await pool.query("UPDATE accounts SET auth_version=auth_version+1 WHERE id=$1",[owner.id]);
 ok(await api(`/api/highlights/users/${owner.id}`,owner.token),401);
 console.log("STAGE3D HIGHLIGHT CRUD, EXPIRED RETENTION, BLOCK/FOLLOW, MODERATION, RANGES, SESSION: PASSED");
 }finally{await pool.query("TRUNCATE TABLE accounts CASCADE");await pool.end();}
});
