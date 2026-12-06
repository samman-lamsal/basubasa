"use strict";
// WSL disposable DB only. Creates throwaway fixture accounts; never calls R2.
const {test}=require("node:test");
const assert=require("node:assert/strict");
const crypto=require("node:crypto");
const path=require("node:path");
const {Pool}=require("pg");
require("dotenv").config({path:path.resolve(__dirname,"../.env.test"),override:true,quiet:true});
const expected={NODE_ENV:"test",DB_NAME:"socialapp_test",DB_HOST:"/var/run/postgresql",DB_USER:"samman",
 BASUBASA_R2_FIRST:"0",BASUBASA_PUBLIC_R2_DELIVERY:"0"};
for(const [k,v] of Object.entries(expected)) assert.equal(process.env[k],v,`Unsafe environment ${k}`);
assert.notEqual(process.env.BASUBASA_ACCOUNT_DELETION_EXECUTE,"1");
assert.notEqual(process.env.BASUBASA_ACCOUNT_MEDIA_DELETE_EXECUTE,"1");
assert.notEqual(process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE,"1");
assert.ok(!process.env.R2_ACCESS_KEY_ID && !process.env.R2_SECRET_ACCESS_KEY);
const pool=new Pool({host:process.env.DB_HOST,database:process.env.DB_NAME,user:process.env.DB_USER,
 port:Number(process.env.DB_PORT||5432),password:process.env.DB_PASSWORD});
const {deleteOne}=require("../services/accountDeletionSafe");
const uuid=()=>crypto.randomUUID();
const clean=[];
async function fixture(label){
 const id=(await pool.query(`INSERT INTO accounts(account_type,email,password_hash)
 VALUES('normal',$1,'ft-disposable') RETURNING id`,[`ft_${label}_${uuid()}@basubasa.invalid`])).rows[0].id;
 clean.push(id);
 await pool.query(`UPDATE accounts SET status='pending_deletion',
  deletion_requested_at=NOW()-INTERVAL '31 days' WHERE id=$1`,[id]);
 return id;
}
async function media(id){
 const asset=uuid();
 await pool.query(`INSERT INTO media_assets(id,owner_account_id,storage_provider,object_key,media_type,
 purpose,mime_type,size_bytes,width,height,status)
 VALUES($1,$2,'r2',$3,'image','post','image/webp',12345,100,100,'ready')`,
 [asset,id,`posts/images/${asset}.webp`]);
 return asset;
}
test("Account deletion commits storage-removal journal atomically and defers evidence",async()=>{
 assert.equal((await pool.query("SELECT current_database() AS db")).rows[0].db,"socialapp_test");
 const jobs=[];
 try{
  const normal=await fixture("normal");
  const asset=await media(normal);jobs.push(asset);
  assert.equal(await deleteOne(pool,normal),"DELETED_QUEUED_1");
  assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM accounts WHERE id=$1",[normal])).rows[0].n,0);
  const row=(await pool.query(`SELECT state,storage_provider,object_key FROM basubasa_account_media_delete_jobs
     WHERE media_id=$1`,[asset])).rows[0];
  assert.equal(row.state,"pending");assert.equal(row.storage_provider,"r2");
  assert.equal(row.object_key,`posts/images/${asset}.webp`);
  assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM media_assets WHERE id=$1",[asset])).rows[0].n,0);

  const holdOwner=await fixture("held");const held=await media(holdOwner);jobs.push(held);
  await pool.query(`INSERT INTO basubasa_media_cleanup_holds(media_id,reason)
    VALUES($1,'Account deletion disposable fixture')`,[held]);
  assert.equal(await deleteOne(pool,holdOwner),"DEFERRED_MEDIA_CLEANUP_HOLD");
  assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM accounts WHERE id=$1",[holdOwner])).rows[0].n,1);
  assert.equal((await pool.query("SELECT COUNT(*)::int AS n FROM basubasa_account_media_delete_jobs WHERE media_id=$1",[held])).rows[0].n,0);
  await pool.query("DELETE FROM basubasa_media_cleanup_holds WHERE media_id=$1",[held]);
  assert.equal(await deleteOne(pool,holdOwner),"DELETED_QUEUED_1");

  const conflictOwner=await fixture("conflict");const conflictMedia=await media(conflictOwner);jobs.push(conflictMedia);
  await pool.query(`INSERT INTO basubasa_account_media_delete_jobs
    (media_id,storage_provider,object_key,media_type,mime_type,size_bytes)
    VALUES($1,'r2',$2,'image','image/webp',12345)`,
    [conflictMedia,`posts/images/${conflictMedia}.webp`]);
  await assert.rejects(deleteOne(pool,conflictOwner),e=>e.code==='23505');
  assert.equal((await pool.query("SELECT COUNT(*)::int n FROM accounts WHERE id=$1",[conflictOwner])).rows[0].n,1);
  assert.equal((await pool.query("SELECT COUNT(*)::int n FROM media_assets WHERE id=$1",[conflictMedia])).rows[0].n,1);
  await pool.query("DELETE FROM basubasa_account_media_delete_jobs WHERE media_id=$1",[conflictMedia]);
  assert.equal(await deleteOne(pool,conflictOwner),"DELETED_QUEUED_1");

  const notDue=(await pool.query(`INSERT INTO accounts(account_type,email,password_hash)
     VALUES('normal',$1,'ft-disposable') RETURNING id`,[`ft_not_due_${uuid()}@basubasa.invalid`])).rows[0].id;
  clean.push(notDue);
  assert.equal(await deleteOne(pool,notDue),"SKIPPED_NOT_DUE");
  console.log("FASTTRACK ACCOUNT DELETE: COMMIT, OUTBOX, HOLD, ROLLBACK AND NOT-DUE PASSED");
 }finally{
  for(const asset of jobs){
   await pool.query("DELETE FROM basubasa_account_media_delete_jobs WHERE media_id=$1",[asset]).catch(()=>{});
  }
  for(const id of clean)await pool.query("DELETE FROM accounts WHERE id=$1",[id]).catch(()=>{});
  await pool.end();
 }
});
