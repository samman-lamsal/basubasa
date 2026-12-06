"use strict";
// Isolated privacy checks. Test database ONLY; no real email/R2 delivery.
const {test} = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const path = require("node:path");
const {Pool} = require("pg");
require("dotenv").config({path:path.join(__dirname,"..",".env.test"),override:true});
for (const [key,value] of Object.entries({NODE_ENV:"test",DB_NAME:"socialapp_test",DB_HOST:"/var/run/postgresql",DB_USER:"samman"})) {
    assert.equal(process.env[key],value);
}
const pool = new Pool({host:"/var/run/postgresql",user:"samman",database:"socialapp_test"});
const {findPublicMedia} = require("../services/publicMediaAccess");
const BASE = "http://127.0.0.1:3001";
async function http(uri,token) {
    const res=await fetch(BASE+uri,{headers:{...(token?{Authorization:`Bearer ${token}`}:{})}});
    return res.status;
}
async function local(key,token) {
    const res=await fetch(BASE+"/api/media/local-authorize",{
        headers:{"X-Basubasa-Original-URI":"/media/"+key,...(token?{Authorization:`Bearer ${token}`}:{})}
    });
    return res.status;
}
async function json(uri,method,body,token) {
    const res=await fetch(BASE+uri,{method,headers:{"Content-Type":"application/json",...(token?{Authorization:`Bearer ${token}`}:{})},body:JSON.stringify(body)});
    return {status:res.status,body:await res.json().catch(()=>null)};
}
async function createUser(prefix) {
    const username=prefix+crypto.randomBytes(5).toString("hex");
    const email=username+"@basubasa.invalid";
    const password="PrivacyDelivery1234!";
    const reg=await json("/api/auth/register","POST",{accountType:"normal",email,password,username,displayName:prefix});
    assert.equal(reg.status,201,`register ${reg.status}`);
    const id=reg.body.account.id;
    await pool.query("UPDATE accounts SET email_verified_at=NOW() WHERE id=$1",[id]);
    const login=await json("/api/auth/login","POST",{email,password});
    assert.equal(login.status,200);
    return {id,token:login.body.accessToken};
}
async function asset(user,provider,purpose,kind) {
    const id=crypto.randomUUID();
    const key=purpose==='post'?`posts/images/${id}.webp`:
         purpose==='avatar'?`avatars/${id}.webp`:
         kind==='video'?`reels/videos/${id}.mp4`:`reels/thumbnails/${id}.webp`;
    const mime=kind==='video'?'video/mp4':'image/webp';
    await pool.query(`INSERT INTO media_assets
      (id,owner_account_id,storage_provider,object_key,media_type,purpose,mime_type,size_bytes,width,height,status,public_delivery_status,public_delivery_approved_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,1024,720,1280,'ready','approved',NOW())`,
      [id,user.id,provider,key,kind,purpose,mime]);
    // All synthetic approved assets, including R2, must have a completed scan
    // and a latest human-review receipt to be eligible for media lookup.
    if(provider==='local' || provider==='r2') {
        // Media creation may already enqueue the safety job through a DB trigger.
        // Reuse that job without bypassing or weakening delivery policy.
        await pool.query(
            'INSERT INTO media_safety_jobs (media_id) VALUES ($1) ON CONFLICT (media_id) DO NOTHING',
            [id]
        );
        const video=kind==='video';
        const summary=video?{scan_type:'sampled_video_frames',frames_scanned:1,further_review_required:true,review_frame_numbers:[],flagged_frame_numbers:[]}:
           {flagged:false,triggered_categories:[]};
        const safety = await pool.query(`UPDATE media_safety_jobs SET status=$2,model_provider='openai',completed_at=NOW(),last_error_code=NULL,result_summary=$3::jsonb WHERE media_id=$1`,[id,video?'review':'clear',JSON.stringify(summary)]);
        assert.equal(safety.rowCount,1,'Expected exactly one synthetic media safety job');
        await pool.query(`INSERT INTO media_delivery_reviews (id,media_id,reviewer_account_id,decision) VALUES ($1,$2,$3,'approve')`,[crypto.randomUUID(),id,user.id]);
    }
    return {id,key};
}
async function post(user,media) {
    const id=crypto.randomUUID();
    await pool.query(`INSERT INTO posts (id,account_id,content,media_id,media_url) VALUES ($1,$2,'test privacy media',$3,'test://media')`,[id,user.id,media.id]);
    return id;
}
async function reel(user,video,thumb) {
    const id=crypto.randomUUID();
    await pool.query(`INSERT INTO reels (id,account_id,video_media_id,thumbnail_media_id,caption,duration_ms,width,height) VALUES ($1,$2,$3,$4,'privacy reel',8000,720,1280)`,[id,user.id,video.id,thumb.id]);
    return id;
}
test("media delivery authorization: private posts, reels, R2 URL fail-closed",async()=>{
    assert.equal((await pool.query("SELECT current_database() AS db")).rows[0].db,'socialapp_test');
    await pool.query("TRUNCATE TABLE accounts CASCADE");
    try {
        const owner=await createUser('medowner');
        const outsider=await createUser('medguest');
        const publicOwner=await createUser('medpublic');
        const image=await asset(owner,'local','post','image'); await post(owner,image);
        const video=await asset(owner,'local','reel','video');
        const thumbnail=await asset(owner,'local','reel','image');
        await reel(owner,video,thumbnail);
        const avatar=await asset(owner,'local','avatar','image');
        await pool.query('UPDATE normal_profiles SET avatar_media_id=$2 WHERE account_id=$1',[owner.id,avatar.id]);
        const publicImage=await asset(publicOwner,'local','post','image'); await post(publicOwner,publicImage);
        const r2Image=await asset(owner,'r2','post','image'); await post(owner,r2Image);

        assert.equal(await local(image.key),204);
        assert.equal(await local(video.key),204);
        assert.equal(await local(publicImage.key),204);
        assert.ok(await findPublicMedia(r2Image.id,null));

        await pool.query('UPDATE normal_profiles SET is_private=TRUE WHERE account_id=$1',[owner.id]);
        for(const key of [image.key,video.key,thumbnail.key]) {
            assert.equal(await local(key),403,`Anonymous direct URL leaked: ${key}`);
            assert.equal(await local(key,outsider.token),403,`Outsider direct URL leaked: ${key}`);
            assert.equal(await local(key,owner.token),204,`Owner denied: ${key}`);
        }
        assert.equal(await local(avatar.key),204,'Avatar should remain public');
        assert.equal(await local(publicImage.key),204,'Public post should remain accessible');
        assert.equal(await findPublicMedia(r2Image.id,null),null,'Anonymous R2 metadata leak');
        assert.equal(await findPublicMedia(r2Image.id,outsider.id),null,'Outsider R2 metadata leak');
        assert.ok(await findPublicMedia(r2Image.id,owner.id),'Owner R2 authorization missing');
        assert.equal(await http(`/api/media/r2/${r2Image.id}`,owner.token),404,'Private R2 owner URL signed');
        console.log('PRIVATE LOCAL MEDIA: NON-FOLLOWERS BLOCKED; OWNER ALLOWED');
        console.log('PRIVATE R2 SIGNED URL: FAIL-CLOSED');

        const request=await json(`/api/follows/${owner.id}`,'POST',{},outsider.token);
        assert.equal(request.status,200);
        assert.equal(request.body.requested,true);
        assert.equal(await local(image.key,outsider.token),403,'Pending follow should not grant access');
        await pool.query('INSERT INTO follows(follower_account_id,followed_account_id) VALUES ($1,$2)',[outsider.id,owner.id]);
        for(const key of [image.key,video.key,thumbnail.key]) {
            assert.equal(await local(key,outsider.token),204,`Approved follower denied ${key}`);
        }
        assert.ok(await findPublicMedia(r2Image.id,outsider.id),'Approved R2 follower metadata should be authorized');
        await pool.query('DELETE FROM follows WHERE follower_account_id=$1 AND followed_account_id=$2',[outsider.id,owner.id]);
        assert.equal(await local(image.key,outsider.token),403,'Removed follower retained media access');
        assert.equal(await findPublicMedia(r2Image.id,outsider.id),null,'Removed follower retained R2 metadata access');
        await pool.query('INSERT INTO blocks(blocker_account_id,blocked_account_id) VALUES ($1,$2)',[owner.id,outsider.id]);
        assert.equal(await local(avatar.key,outsider.token),403,'Block must also hide avatar');
        assert.equal(await findPublicMedia(r2Image.id,outsider.id),null);
        console.log('PENDING/APPROVED/REVOKED/BLOCKED FOLLOWER MEDIA: VERIFIED');
    } finally {
        await pool.query('TRUNCATE TABLE accounts CASCADE');
        await pool.end();
    }
});
