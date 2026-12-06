"use strict";
// Stage3G2D: transactional PostgreSQL verification of the same SQL used by
// all five cleanup stages. Nothing is enqueued, tombstoned or deleted.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const {Pool} = require("pg");
require("dotenv").config({path:path.resolve(__dirname,"../.env.test"),override:true,quiet:true});
assert.equal(process.env.NODE_ENV,"test");
assert.equal(process.env.DB_NAME,"socialapp_test");
assert.equal(process.env.DB_HOST,"/var/run/postgresql");
assert.equal(process.env.DB_USER,"samman");
assert.notEqual(process.env.BASUBASA_MEDIA_CLEANUP_TOMBSTONE_ENABLED,"1");
assert.notEqual(process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE,"1");
if (process.env.R2_ACCESS_KEY_ID || process.env.R2_SECRET_ACCESS_KEY) throw Error("Real cloud credentials must not be available");
const pool = new Pool({host:process.env.DB_HOST,port:Number(process.env.DB_PORT||5432),database:process.env.DB_NAME,user:process.env.DB_USER,password:process.env.DB_PASSWORD,connectionTimeoutMillis:5000});
const uuid = () => crypto.randomUUID();
const root = path.resolve(__dirname,"..");
function sourceSQL(file,name){
 const content=fs.readFileSync(path.join(root,"scripts",file),"utf8");
 const expression=new RegExp("const\\s+"+name+"\\s*=\\s*await\\s+(?:pool|client)\\.query\\(\\s*`([\\s\\S]*?)`");
 const match=content.match(expression);
 assert.ok(match,`SQL not found: ${file}`);
 assert.match(match[1],/media_delivery_reviews/);
 assert.match(match[1],/public_delivery_status/);
 return match[1];
}
const sql={
 planner:sourceSQL("mediaCleanupQueuePlan.js","eligible").replace(/LIMIT\s+100\s*$/i,"LIMIT 100000"),
 preflight:sourceSQL("mediaCleanupPreflight.js","result"),
 tombstone:sourceSQL("mediaCleanupTombstone.js","checks"),
 deletion:sourceSQL("mediaCleanupDeleteWorker.js","safe"),
 dryrun:sourceSQL("mediaCleanupDryRun.js","result"),
};
async function main(){
 const c=await pool.connect();
 let begun=false;
 try{
  assert.equal((await c.query("SELECT current_database() AS db")).rows[0].db,"socialapp_test");
  await c.query("BEGIN");begun=true;
  await c.query("SET LOCAL statement_timeout='30000ms'");
  await c.query("SET LOCAL lock_timeout='2000ms'");
  const account = async (role) => {
   const id=(await c.query(`INSERT INTO public.accounts(account_type,email,password_hash,role)
    VALUES('normal',$1,'stage3g2d-transaction-fixture',$2) RETURNING id`,[uuid()+"@basubasa.invalid",role])).rows[0].id;
   await c.query("INSERT INTO public.normal_profiles(account_id,username) VALUES ($1,$2)",[id,"g2d_"+crypto.randomBytes(6).toString("hex")]);
   return id;
  };
  const owner=await account("user"),moderator=await account("moderator");
  async function media(){
   const id=uuid();
   await c.query(`INSERT INTO public.media_assets(
    id,owner_account_id,storage_provider,object_key,media_type,purpose,mime_type,
    size_bytes,width,height,status,public_delivery_status,created_at)
    VALUES($1,$2,'r2',$3,'video','story','video/mp4',42000,720,1280,'ready','pending',NOW()-INTERVAL '65 days')`,
    [id,owner,`reels/videos/${id}.mp4`]);
   // The DB trigger creates the media_safety_jobs row. Do not insert a duplicate.
   const job=await c.query(`UPDATE public.media_safety_jobs SET
     status='review',model_provider='openai',last_error_code=NULL,
     completed_at=NOW()-INTERVAL '64 days',updated_at=NOW()-INTERVAL '64 days',lease_expires_at=NULL,
     result_summary=$2::jsonb WHERE media_id=$1`,
    [id,JSON.stringify({scan_type:'sampled_video_frames',frames_scanned:12,review_frame_numbers:[],further_review_required:true})]);
   assert.equal(job.rowCount,1);
   await c.query(`INSERT INTO public.story_video_uploads(media_id,owner_account_id,duration_ms,width,height,created_at)
    VALUES($1,$2,15000,720,1280,NOW()-INTERVAL '65 days')`,[id,owner]);
   await c.query(`INSERT INTO public.basubasa_media_cleanup_queue(media_id,eligible_at)
    VALUES($1,NOW()-INTERVAL '1 day')`,[id]);
   return id;
  }
  async function review(mediaId,decision){
   const mapped={approve:'approved',reject:'rejected',revoke:'revoked'};
   assert.ok(mapped[decision]);
   await c.query(`INSERT INTO public.media_delivery_reviews(id,media_id,reviewer_account_id,decision,note,created_at)
    VALUES($4,$1,$2,$3,'stage3g2d transaction-only fixture',NOW()-INTERVAL '45 days')`,[mediaId,moderator,decision,uuid()]);
   await c.query(`UPDATE public.media_assets SET public_delivery_status=$2::varchar,
    public_delivery_approved_at=CASE WHEN $2::varchar='approved'
      THEN NOW()-INTERVAL '55 days' ELSE public_delivery_approved_at END WHERE id=$1`,[mediaId,mapped[decision]]);
  }
  async function snapshot(id){
   const dry=(await c.query(sql.dryrun)).rows.find(row=>row.id===id);
   assert.ok(dry,'Missing dry-run row');
   const eligible=(await c.query(sql.planner)).rows.some(row=>row.id===id);
   const pre=(await c.query(sql.preflight,[id])).rows[0];
   const tomb=(await c.query(sql.tombstone,[id])).rows[0];
   const del=(await c.query(sql.deletion,[id])).rows[0];
   assert.ok(pre && tomb && del);
   return {dry:dry.cleanup_class,eligible,pre:pre.verdict,tomb,del};
  }
  // 1. A video waiting for a human decision must never become eligible.
  const pending=await media();
  let s=await snapshot(pending);
  assert.equal(s.dry,"PROTECTED_MODERATION"); assert.equal(s.eligible,false);
  assert.equal(s.pre,"PROTECTED_MODERATION"); assert.equal(s.tomb.unresolved_moderation,true);
  assert.equal(s.del.unresolved_moderation,true);
  console.log("1/9 UNRESOLVED HUMAN REVIEW: PROTECTED");
  // 2. Explicit human rejection closes the video moderation hold.
  const rejected=await media();await review(rejected,"reject");s=await snapshot(rejected);
  assert.equal(s.dry,"CANDIDATE_ONLY");assert.equal(s.eligible,true);
  assert.equal(s.pre,"READY_FOR_FUTURE_CLEANUP");assert.equal(s.tomb.unresolved_moderation,false);
  assert.equal(s.del.unresolved_moderation,false);
  console.log("2/9 REJECTED + AGED VIDEO: ELIGIBLE (NO DELETE)");
  // 3. Approved but unused uploads can eventually be reclaimed.
  const unused=await media();await review(unused,"approve");s=await snapshot(unused);
  assert.equal(s.dry,"CANDIDATE_ONLY");assert.equal(s.eligible,true);
  console.log("3/9 APPROVED BUT UNATTACHED + AGED: ELIGIBLE (NO DELETE)");
  // 4. Approved active Stories continue to be protected.
  const active=await media();await review(active,"approve");
  const activeStory=(await c.query(`INSERT INTO public.stories(account_id,media_id,duration_ms)
   VALUES($1,$2,15000) RETURNING id`,[owner,active])).rows[0].id;
  s=await snapshot(active);
  assert.equal(s.dry,"PROTECTED_STORY_OR_HIGHLIGHT");assert.equal(s.eligible,false);
  assert.equal(s.pre,"PROTECTED_STORY_OR_HIGHLIGHT");assert.equal(s.del.live_story_or_highlight,true);
  console.log("4/9 ACTIVE VIDEO STORY: PROTECTED");
  // 5. Expired videos held by a Highlight remain protected.
  const hi=(await c.query(`INSERT INTO public.story_highlights(account_id,title)
   VALUES($1,'Stage3G2D retained') RETURNING id`,[owner])).rows[0].id;
  await c.query(`INSERT INTO public.story_highlight_items(highlight_id,story_id,position) VALUES($1,$2,0)`,[hi,activeStory]);
  await c.query(`UPDATE public.stories SET created_at=NOW()-INTERVAL '46 days',expires_at=NOW()-INTERVAL '45 days'
    WHERE id=$1`,[activeStory]);
  s=await snapshot(active);assert.equal(s.dry,"PROTECTED_STORY_OR_HIGHLIGHT");assert.equal(s.eligible,false);
  console.log("5/9 EXPIRED VIDEO RETAINED IN HIGHLIGHT: PROTECTED");
  // 6. After removing from Highlight, old Story becomes eligible.
  await c.query(`DELETE FROM public.story_highlight_items WHERE highlight_id=$1`,[hi]);
  s=await snapshot(active);
  assert.equal(s.dry,"CANDIDATE_ONLY");assert.equal(s.eligible,true);
  assert.equal(s.del.recent_story,false);
  console.log("6/9 EXPIRED VIDEO AFTER HIGHLIGHT REMOVAL: ELIGIBLE");
  // 7. Recent approval starts a new 30-day buffer.
  const recent=await media();await review(recent,"approve");
  await c.query("UPDATE public.media_assets SET public_delivery_approved_at=NOW() WHERE id=$1",[recent]);
  s=await snapshot(recent);assert.equal(s.dry,"RETAIN_30_DAYS");assert.equal(s.eligible,false);
  console.log("7/9 RECENT APPROVAL: RETAINED");
  // 8. A mismatched latest decision must never be treated as terminal.
  const inconsistent=await media();await review(inconsistent,"approve");
  await c.query(`INSERT INTO public.media_delivery_reviews(id,media_id,reviewer_account_id,decision,note,created_at)
   VALUES($3,$1,$2,'revoke','stage3g2d review mismatch',NOW()-INTERVAL '1 day')`,[inconsistent,moderator,uuid()]);
  s=await snapshot(inconsistent);assert.equal(s.dry,"PROTECTED_MODERATION");assert.equal(s.eligible,false);
  console.log("8/9 MISMATCHED LATEST HUMAN REVIEW: PROTECTED");
  // 9. Fresh human rejection should also receive a 30-day post-decision buffer.
  const justRejected=await media();await review(justRejected,"reject");
  await c.query(`UPDATE public.media_delivery_reviews SET created_at=NOW()
     WHERE media_id=$1`,[justRejected]);
  s=await snapshot(justRejected);
  assert.equal(s.dry,"RETAIN_30_DAYS"); assert.equal(s.eligible,false);
  assert.equal(s.pre,"RETAIN_30_DAYS"); assert.equal(s.tomb.old_enough,false);
  assert.equal(s.del.recent_human_review,true);
  console.log("9/9 RECENT HUMAN REJECTION: 30-DAY BUFFER PROTECTED");
  console.log("STAGE3G2D VIDEO STORAGE RETENTION PARITY: 9/9 PASSED");
 }finally{
  if(begun)await c.query("ROLLBACK").catch(()=>{});
  c.release();await pool.end();
  console.log("TRANSACTION ROLLED BACK; NO MEDIA OR R2 DELETION");
 }
}
main().catch(e=>{console.error("STAGE3G2D VERIFICATION FAILED:",e.code||e.message);process.exitCode=1});
