'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const crypto=require('node:crypto');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
const {Pool}=require('pg');
require('dotenv').config({path:path.join(__dirname,'..','.env.test'),override:true,quiet:true});
for(const [key,value] of Object.entries({NODE_ENV:'test',DB_NAME:'socialapp_test',DB_HOST:'/var/run/postgresql',DB_USER:'samman',BASUBASA_R2_FIRST:'0'})) assert.equal(process.env[key],value);
const BASE='http://127.0.0.1:3001';
const pool=new Pool({host:process.env.DB_HOST,port:Number(process.env.DB_PORT||5432),database:'socialapp_test',user:'samman',password:process.env.DB_PASSWORD});
const exec=promisify(execFile);
async function api(route,token,method='GET',body){
 const r=await fetch(BASE+route,{method,headers:{...(token?{Authorization:`Bearer ${token}`}:{}) ,...(body===undefined?{}:{'Content-Type':'application/json'})}, ...(body===undefined?{}:{body:JSON.stringify(body)})});
 const v=await r.json(); return {status:r.status,body:v};
}
function ok(r,status=200){assert.equal(r.status,status,JSON.stringify(r.body));return r.body;}
async function makeUser(){
 const name='vid'+crypto.randomBytes(6).toString('hex');const email=name+'@basubasa.invalid';
 const password='Stage3G2BTestPassword2026!';
 const created=ok(await api('/api/auth/register',null,'POST',{accountType:'normal',username:name,email,password,displayName:name}),201);
 await pool.query('UPDATE accounts SET email_verified_at=NOW() WHERE id=$1',[created.account.id]);
 const login=ok(await api('/api/auth/login',null,'POST',{email,password}));
 return {id:created.account.id,token:login.accessToken};
}
async function sample(file,seconds){
 await exec('ffmpeg',['-nostdin','-hide_banner','-loglevel','error','-y','-f','lavfi','-i','color=c=blue:s=160x288:r=12',
   '-t',String(seconds),'-an','-c:v','libx264','-threads','1','-pix_fmt','yuv420p','-movflags','+faststart',file],{timeout:60000});
}
async function upload(token,file){
 const fd=new FormData();fd.set('video',new Blob([await fs.readFile(file)],{type:'video/mp4'}),'story.mp4');
 const response=await fetch(BASE+'/api/stories/video/upload',{method:'POST',headers:{Authorization:`Bearer ${token}`},body:fd});
 return {status:response.status,body:await response.json()};
}
test('Stage3G2B: bounded normalized video reservation, pending moderation and no early publication',async()=>{
 assert.equal((await pool.query('SELECT current_database() AS db')).rows[0].db,'socialapp_test');
 await pool.query('TRUNCATE TABLE accounts CASCADE');
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'basubasa-3g2b-video-'));
 try{
  const owner=await makeUser();
  const noAuth=ok(await api('/api/stories/video/upload'),401);assert.equal(noAuth.success,false);
  const good=path.join(dir,'good.mp4'),long=path.join(dir,'long.mp4');
  await sample(good,2);await sample(long,31);
  const oversize=await upload(owner.token,long);
  assert.equal(oversize.status,422,JSON.stringify(oversize.body));
  const up=ok(await upload(owner.token,good),201);
  const id=up.media.id;
  assert.equal(up.media.reviewStatus,'pending');
  assert.equal(up.media.requiresApproval,true);
  assert.equal(up.media.width,720);assert.equal(up.media.height,1280);
  assert.ok(up.media.durationMs>=1500&&up.media.durationMs<=30000);
  assert.ok(!JSON.stringify(up).includes('http'));
  const r=await pool.query(`SELECT m.purpose,m.media_type,m.public_delivery_status,m.storage_provider,
        m.object_key,m.size_bytes,v.duration_ms,j.status AS safety_status
    FROM media_assets m
    JOIN story_video_uploads v ON v.media_id=m.id
    JOIN media_safety_jobs j ON j.media_id=m.id
    WHERE m.id=$1 AND m.owner_account_id=$2`,[id,owner.id]);
  assert.equal(r.rowCount,1);
  const m=r.rows[0];
  assert.equal(m.purpose,'story');assert.equal(m.media_type,'video');
  assert.equal(m.storage_provider,'r2');assert.equal(m.public_delivery_status,'pending');
  assert.equal(m.object_key,`reels/videos/${id}.mp4`);
  assert.ok(Number(m.size_bytes)>100&&Number(m.size_bytes)<25*1024*1024);
  assert.equal(Number(m.duration_ms),up.media.durationMs);
  assert.ok(['pending','queued'].includes(m.safety_status),m.safety_status);
  const story=await api('/api/stories',owner.token,'POST',{mediaId:id,durationMs:up.media.durationMs});
  assert.notEqual(story.status,201,'Uploading must not publish before independent approval');
  assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM stories WHERE media_id=$1',[id])).rows[0].n,0);
  const root=process.env.BASUBASA_TEST_STORY_VIDEO_ROOT;
  assert.ok(root&&root.startsWith('/var/tmp/'));
  const raw=await fs.readdir(path.join(root,'raw'));
  const output=await fs.readdir(path.join(root,'normalized'));
  assert.equal(raw.length,0,'Raw video remains after processing');
  assert.equal(output.length,0,'Normalized temp video remains after processing');
  console.log('STAGE3G2B PRIVATE PENDING UPLOAD, SERVER DURATION, QUOTA, TMP CLEANUP: PASSED');
 }finally{await fs.rm(dir,{recursive:true,force:true});await pool.query('TRUNCATE TABLE accounts CASCADE');await pool.end();}
});
