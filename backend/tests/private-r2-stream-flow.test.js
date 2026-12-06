"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const path = require("node:path");
const {Pool} = require("pg");
require("dotenv").config({path:path.join(__dirname,"..",".env.test"),override:true});
for (const [k,v] of Object.entries({NODE_ENV:"test",DB_NAME:"socialapp_test",DB_HOST:"/var/run/postgresql",DB_USER:"samman"})) assert.equal(process.env[k],v);
const pool = new Pool({host:"/var/run/postgresql",user:"samman",database:"socialapp_test"});
const base="http://127.0.0.1:3001";
async function req(route,token,extra={}) {
    const {headers={},...options}=extra;
    return fetch(base+route,{...options,headers:{...(token?{Authorization:`Bearer ${token}`}:{}) ,...headers}});
}
async function j(route,method,body,token) {
    const r=await fetch(base+route,{method,headers:{"Content-Type":"application/json",...(token?{Authorization:`Bearer ${token}`}:{})},body:JSON.stringify(body)});
    return {status:r.status,body:await r.json().catch(()=>null)};
}
async function user(prefix) {
    const username=prefix+crypto.randomBytes(5).toString("hex");
    const email=username+"@basubasa.invalid";
    const password="BasubasaPrivateR2Test123!";
    const reg=await j("/api/auth/register","POST",{accountType:"normal",username,email,password,displayName:prefix});
    assert.equal(reg.status,201,JSON.stringify(reg.body));
    const id=reg.body.account.id;
    await pool.query("UPDATE accounts SET email_verified_at=NOW() WHERE id=$1",[id]);
    const login=await j("/api/auth/login","POST",{email,password});
    assert.equal(login.status,200,JSON.stringify(login.body));
    return {id,token:login.body.accessToken};
}
async function media(owner,purpose,kind,providedId=null) {
    const id=providedId || crypto.randomUUID();
    const key=purpose==="post" ? `posts/images/${id}.webp`:
      kind==="video" ? `reels/videos/${id}.mp4`:`reels/thumbnails/${id}.webp`;
    const mime=kind==="video" ? "video/mp4":"image/webp";
    const size=kind==="video" ? 3*1024*1024+123 : id === "f2f2f2f2-12ab-4def-8abc-0123456789ab" ? 2*1024*1024+123 : 1024;
    await pool.query(`INSERT INTO media_assets
      (id,owner_account_id,storage_provider,object_key,media_type,purpose,mime_type,size_bytes,width,height,status,public_delivery_status,public_delivery_approved_at)
      VALUES ($1,$2,'r2',$3,$4,$5,$6,$7,720,1280,'ready','approved',NOW())`,
      [id,owner.id,key,kind,purpose,mime,size]);
    await pool.query('INSERT INTO media_safety_jobs (media_id) VALUES ($1) ON CONFLICT (media_id) DO NOTHING',[id]);
    const video=kind==="video";
    const summary= video ? {scan_type:"sampled_video_frames",frames_scanned:1,further_review_required:true,review_frame_numbers:[],flagged_frame_numbers:[]}:
     {flagged:false,triggered_categories:[]};
    const r=await pool.query(`UPDATE media_safety_jobs SET status=$2,model_provider='openai',completed_at=NOW(),last_error_code=NULL,result_summary=$3::jsonb WHERE media_id=$1`,[id,video?"review":"clear",JSON.stringify(summary)]);
    assert.equal(r.rowCount,1);
    await pool.query("INSERT INTO media_delivery_reviews(id,media_id,reviewer_account_id,decision) VALUES ($1,$2,$3,'approve')",[crypto.randomUUID(),id,owner.id]);
    return {id,key,size};
}
async function addPost(owner,m) {
    const id=crypto.randomUUID();
    await pool.query("INSERT INTO posts (id,account_id,content,media_id,media_url) VALUES ($1,$2,'Private R2 test',$3,'https://basubasa.invalid/test')",[id,owner.id,m.id]);
}
async function addReel(owner,v,t) {
    const id=crypto.randomUUID();
    await pool.query("INSERT INTO reels(id,account_id,video_media_id,thumbnail_media_id,caption,duration_ms,width,height) VALUES ($1,$2,$3,$4,'Private R2 test',8000,720,1280)",[id,owner.id,v.id,t.id]);
}
test("authenticated R2 streaming: owner, approved follower, ranges, revocation, moderation",async()=>{
    assert.equal((await pool.query("SELECT current_database() AS db")).rows[0].db,"socialapp_test");
    await pool.query("TRUNCATE TABLE accounts CASCADE");
    try {
        const owner=await user("r2owner");
        const outsider=await user("r2visitor");
        const image=await media(owner,"post","image");await addPost(owner,image);
        const largeImage=await media(owner,"post","image","f2f2f2f2-12ab-4def-8abc-0123456789ab");
        await addPost(owner,largeImage);
        const video=await media(owner,"reel","video");
        const thumb=await media(owner,"reel","image");await addReel(owner,video,thumb);
        await pool.query("UPDATE normal_profiles SET is_private=TRUE WHERE account_id=$1",[owner.id]);
        const img=`/api/media/private/${image.id}`;
        const vid=`/api/media/private/${video.id}`;
        const thumbPath=`/api/media/private/${thumb.id}`;
        assert.equal((await req(img)).status,401);
        assert.equal((await req(img,outsider.token)).status,404);
        assert.equal((await req(thumbPath,outsider.token)).status,404);
        assert.equal((await req(vid,outsider.token)).status,404);
        const owned=await req(img,owner.token);
        assert.equal(owned.status,200);
        assert.equal(owned.headers.get("cache-control").includes("no-store"),true);
        assert.equal(owned.headers.get("content-type"),"image/webp");
        assert.equal((await owned.arrayBuffer()).byteLength,1024);
        const head=await req(img,owner.token,{method:"HEAD"});
        assert.equal(head.status,200);assert.equal(head.headers.get("content-length"),"1024");
        const large=await req(`/api/media/private/${largeImage.id}`,owner.token);
        assert.equal(large.status,200,"full private image should use HTTP 200");
        assert.equal(large.headers.get("content-length"),String(largeImage.size));
        assert.equal(large.headers.get("content-range"),null);
        assert.equal((await large.arrayBuffer()).byteLength,largeImage.size,
            "large private WebP must not be truncated at 1 MiB");
        const largeRange=await req(`/api/media/private/${largeImage.id}`,owner.token,
            {headers:{Range:"bytes=1048576-"}});
        assert.equal(largeRange.status,206);
        assert.equal((await largeRange.arrayBuffer()).byteLength,largeImage.size-1048576);
        const data=await req(vid,owner.token);
        assert.equal(data.status,206);
        assert.equal(data.headers.get("content-range"),`bytes 0-1048575/${video.size}`);
        assert.equal((await data.arrayBuffer()).byteLength,1048576);
        const seek=await req(vid,owner.token,{headers:{Range:"bytes=1048576-"}});
        assert.equal(seek.status,206);
        assert.equal(seek.headers.get("content-range"),`bytes 1048576-2097151/${video.size}`);
        assert.equal((await seek.arrayBuffer()).byteLength,1048576);
        const invalid=await req(vid,owner.token,{headers:{Range:"bytes=0-99,101-199"}});
        assert.equal(invalid.status,416);
        const pending=await j(`/api/follows/${owner.id}`,'POST',{},outsider.token);
        assert.equal(pending.status,200);assert.equal(pending.body.requested,true);
        assert.equal((await req(img,outsider.token)).status,404);
        await pool.query("INSERT INTO follows(follower_account_id,followed_account_id) VALUES ($1,$2)",[outsider.id,owner.id]);
        assert.equal((await req(img,outsider.token)).status,200);
        assert.equal((await req(thumbPath,outsider.token)).status,200);
        assert.equal((await req(vid,outsider.token,{headers:{Range:'bytes=2048-4095'}})).status,206);
        await pool.query("DELETE FROM follows WHERE follower_account_id=$1 AND followed_account_id=$2",[outsider.id,owner.id]);
        assert.equal((await req(img,outsider.token)).status,404);
        await pool.query("INSERT INTO blocks(blocker_account_id,blocked_account_id) VALUES ($1,$2)",[owner.id,outsider.id]);
        assert.equal((await req(thumbPath,outsider.token)).status,404);
        // A revoked media review MUST override prior approvals.
        await pool.query("UPDATE media_delivery_reviews SET created_at=NOW()-INTERVAL '1 day' WHERE media_id=$1",[image.id]);
        await pool.query("INSERT INTO media_delivery_reviews(id,media_id,reviewer_account_id,decision) VALUES ($1,$2,$3,'revoke')",[crypto.randomUUID(),image.id,owner.id]);
        assert.equal((await req(img,owner.token)).status,404);
        await pool.query("UPDATE normal_profiles SET is_private=FALSE WHERE account_id=$1",[owner.id]);
        assert.equal((await req(vid,owner.token)).status,404,'private route must not become public on toggle');
        console.log('AUTHENTICATED R2: LARGE WEBP COMPLETE, NO SIGNED URL, VIDEO SEEK, SESSION AUTH: PASSED');
        console.log('PRIVATE FOLLOW REQUEST / REVOCATION / BLOCK / LATEST MODERATION REVIEW: PASSED');
    } finally {
        await pool.query("TRUNCATE TABLE accounts CASCADE");
        await pool.end();
    }
});
