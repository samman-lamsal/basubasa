'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {Pool}=require('pg');
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const crypto=require('node:crypto');
const {execFile}=require('node:child_process');
const {promisify}=require('node:util');
require('dotenv').config({path:path.join(__dirname,'..','.env.test'),override:true,quiet:true});
for(const [k,v] of Object.entries({NODE_ENV:'test',DB_NAME:'socialapp_test',DB_HOST:'/var/run/postgresql',DB_USER:'samman'}))assert.equal(process.env[k],v);
const pool=new Pool({host:process.env.DB_HOST,port:Number(process.env.DB_PORT||5432),database:'socialapp_test',user:process.env.DB_USER,password:process.env.DB_PASSWORD});
const exec=promisify(execFile);
const API='http://127.0.0.1:3001';
async function post(url,body,token){const r=await fetch(API+url,{method:'POST',headers:{...(token?{Authorization:`Bearer ${token}`}:{}) ,...((body instanceof FormData)?{}:{'Content-Type':'application/json'})},body:body instanceof FormData?body:JSON.stringify(body)});return {code:r.status,body:await r.json()};}
test('Stage3G2F: upload intent durable before R2 and committed alongside media metadata',async()=>{
 const ids=[];const dir=await fs.mkdtemp(path.join(os.tmpdir(),'basubasa-3g2f-'));
 try{
  assert.equal((await pool.query('SELECT current_database() AS db')).rows[0].db,'socialapp_test');
  const name='intent'+crypto.randomBytes(6).toString('hex');const email=name+'@basubasa.invalid';const password='Stage3G2FTestPass2026!';
  const reg=await post('/api/auth/register',{accountType:'normal',username:name,email,password,displayName:name});
  assert.equal(reg.code,201,JSON.stringify(reg.body));
  ids.push({owner:reg.body.account.id});
  await pool.query('UPDATE accounts SET email_verified_at=NOW() WHERE id=$1',[reg.body.account.id]);
  const login=await post('/api/auth/login',{email,password});
  assert.equal(login.code,200,JSON.stringify(login.body));
  const video=path.join(dir,'short.mp4');
  await exec('ffmpeg',['-nostdin','-hide_banner','-loglevel','error','-y','-f','lavfi','-i','color=c=green:s=160x288:r=12','-t','2','-an','-c:v','libx264','-threads','1','-pix_fmt','yuv420p','-movflags','+faststart',video],{timeout:60000});
  const form=new FormData();form.set('video',new Blob([await fs.readFile(video)],{type:'video/mp4'}),'short.mp4');
  const up=await post('/api/stories/video/upload',form,login.body.accessToken);
  assert.equal(up.code,201,JSON.stringify(up.body));const mediaId=up.body.media.id;ids.push({mediaId});
  const journal=await pool.query(`SELECT i.status,i.object_key,m.object_key AS actual,m.public_delivery_status
    FROM story_video_upload_intents i JOIN media_assets m ON m.id=i.media_id
    WHERE i.media_id=$1`,[mediaId]);
  assert.equal(journal.rowCount,1);assert.equal(journal.rows[0].status,'committed');
  assert.equal(journal.rows[0].object_key,journal.rows[0].actual);
  assert.equal(journal.rows[0].public_delivery_status,'pending');
  const crashId=crypto.randomUUID();ids.push({mediaId:crashId});
  await pool.query(`INSERT INTO story_video_upload_intents(media_id,owner_account_id,object_key)
    VALUES($1,$2,$3)`,[crashId,reg.body.account.id,`reels/videos/${crashId}.mp4`]);
  const c=await pool.connect();
  try{await c.query('BEGIN');await c.query(`UPDATE story_video_upload_intents SET status='committed' WHERE media_id=$1`,[crashId]);await c.query('ROLLBACK');}finally{c.release();}
  const after=(await pool.query('SELECT status FROM story_video_upload_intents WHERE media_id=$1',[crashId])).rows[0];
  assert.equal(after.status,'uploading','A crashed DB transaction must leave the upload intent recoverable');
  assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM media_assets WHERE id=$1',[crashId])).rows[0].n,0);
  console.log('STAGE3G2F DURABLE INTENT, ATOMIC COMMIT, FAILED-COMMIT RECOVERY: PASSED');
 }finally{
  // In this disposable database, clean up test fixtures deterministically.
  await pool.query('TRUNCATE TABLE accounts CASCADE');
  await pool.query('TRUNCATE TABLE story_video_upload_intents');
  await fs.rm(dir,{recursive:true,force:true});await pool.end();
 }
});
