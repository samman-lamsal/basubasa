"use strict";
// Stage3F: testing real source SQL and PostgreSQL triggers INSIDE ONE ROLLED-BACK
// transaction. No remote object or filesystem deletion; no API startup.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
require('dotenv').config({path:path.resolve(__dirname,'../.env.test'),override:true,quiet:true});
assert.equal(process.env.NODE_ENV,'test');
assert.equal(process.env.DB_NAME,'socialapp_test');
assert.equal(process.env.DB_HOST,'/var/run/postgresql');
assert.equal(process.env.DB_USER,'samman');
assert.notEqual(process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE,'1');
assert.notEqual(process.env.BASUBASA_MEDIA_CLEANUP_TOMBSTONE_ENABLED,'1');
const pool = new Pool({host:process.env.DB_HOST,port:Number(process.env.DB_PORT||5432),
  database:process.env.DB_NAME,user:process.env.DB_USER,password:process.env.DB_PASSWORD,
  connectionTimeoutMillis:5000});
const uuid=()=>crypto.randomUUID();
const directory=path.resolve(__dirname,'..');
function sqlFrom(filename,name){
 const source=fs.readFileSync(path.join(directory,'scripts',filename),'utf8');
 const pattern=new RegExp('const\\s+'+name+'\\s*=\\s*await\\s+(?:pool|client)\\.query\\(\\s*`([\\s\\S]*?)`');
 const match=source.match(pattern);
 assert.ok(match,filename+': SQL not found');
 assert.match(match[1],/stories/);
 return match[1];
}
const drySql=sqlFrom('mediaCleanupDryRun.js','result');
const planSql=sqlFrom('mediaCleanupQueuePlan.js','eligible');
const preSql=sqlFrom('mediaCleanupPreflight.js','result');
const tombSql=sqlFrom('mediaCleanupTombstone.js','checks');
const delSql=sqlFrom('mediaCleanupDeleteWorker.js','safe');
assert.match(drySql,/legacy_protected/);
assert.match(drySql,/active_hold/);
assert.match(drySql,/public_delivery_approved_at/);
async function main(){
 const c=await pool.connect();
 try{
  assert.equal((await c.query('SELECT current_database() db')).rows[0].db,'socialapp_test');
  await c.query('BEGIN');
  await c.query("SET LOCAL statement_timeout='15000ms'");
  await c.query("SET LOCAL lock_timeout='2000ms'");
  // Construct test-only account and media. The auto moderation safety-job
  // trigger inserts a row; UPDATE that row, do not INSERT another one.
  const owner=(await c.query(`INSERT INTO accounts(account_type,email,password_hash)
   VALUES('normal',$1,'stage3f-disposable') RETURNING id`,[uuid()+'@basubasa.invalid'])).rows[0].id;
  await c.query(`INSERT INTO normal_profiles(account_id,username,display_name)
    VALUES($1,$2,'Stage3F transaction-only fixture')`,[owner,'st3f_'+crypto.randomBytes(6).toString('hex')]);
  const assets=[];
  async function media(){
    const id=uuid(); assets.push(id);
    await c.query(`INSERT INTO media_assets(id,owner_account_id,storage_provider,object_key,
      media_type,purpose,mime_type,size_bytes,width,height,status,created_at)
      VALUES($1,$2,'r2',$3,'image','post','image/webp',40960,240,240,'ready',NOW()-INTERVAL '65 days')`,
      [id,owner,'posts/images/'+id+'.webp']);
    const updated=await c.query(`UPDATE media_safety_jobs SET status='clear',
      model_provider='test',result_summary='{"flagged":false}'::jsonb,
      completed_at=NOW(),updated_at=NOW(),lease_expires_at=NULL,last_error_code=NULL
      WHERE media_id=$1`,[id]);
    assert.equal(updated.rowCount,1,'Auto-created safety job must exist');
    await c.query(`INSERT INTO basubasa_media_cleanup_queue(media_id,eligible_at)
      VALUES($1,NOW()-INTERVAL '1 day')`,[id]);
    return id;
  }
  async function story(id){
    return (await c.query('INSERT INTO stories(account_id,media_id) VALUES($1,$2) RETURNING id',
       [owner,id])).rows[0].id;
  }
  async function expire(id,days=45){
    await c.query(`UPDATE stories SET created_at=NOW()-($2 * INTERVAL '1 day')-INTERVAL '1 day',
      expires_at=NOW()-($2 * INTERVAL '1 day') WHERE id=$1`,[id,days]);
  }
  async function snapshot(id){
    const dry=(await c.query(drySql)).rows.find(x=>x.id===id);
    assert.ok(dry,'Dry-run row exists');
    // The existing planner has LIMIT 100, so remove just that limit for
    // fixture coverage. All its eligibility predicates are unchanged.
    const unlimited=planSql.replace(/LIMIT\s+100\s*$/i,'LIMIT 100000');
    assert.notEqual(unlimited,planSql,'Planner limit was not recognized');
    const eligible=(await c.query(unlimited)).rows.some(x=>x.id===id);
    const pre=(await c.query(preSql,[id])).rows[0];
    const tomb=(await c.query(tombSql,[id])).rows[0];
    const deletion=(await c.query(delSql,[id])).rows[0];
    assert.ok(pre && tomb && deletion);
    return {dry:dry.cleanup_class,eligible,pre:pre.verdict,tomb,del:deletion};
  }
  async function denied(sql,params){
    await c.query('SAVEPOINT stage3f_denied');
    let code;
    try{await c.query(sql,params);}catch(error){code=error.code;}
    await c.query('ROLLBACK TO SAVEPOINT stage3f_denied');
    await c.query('RELEASE SAVEPOINT stage3f_denied');
    assert.equal(code,'23514','Must fail closed at PostgreSQL guard');
  }
  // 1. A live Story always blocks all cleanup stages.
  const active=await media(),activeStory=await story(active);
  let s=await snapshot(active);
  assert.equal(s.dry,'PROTECTED_STORY_OR_HIGHLIGHT');
  assert.equal(s.eligible,false); assert.equal(s.pre,'PROTECTED_STORY_OR_HIGHLIGHT');
  assert.equal(s.tomb.live_story_or_highlight,true); assert.equal(s.del.live_story_or_highlight,true);
  await denied("UPDATE basubasa_media_cleanup_queue SET state='tombstoned' WHERE media_id=$1",[active]);
  console.log('1/7 ACTIVE STORY: PROTECTED');
  // 2. Expired Story retained in a Highlight stays protected.
  const heldByHighlight=await media(),highlightStory=await story(heldByHighlight);
  const highlight=(await c.query("INSERT INTO story_highlights(account_id,title) VALUES($1,'Retained') RETURNING id",[owner])).rows[0].id;
  await c.query('INSERT INTO story_highlight_items(highlight_id,story_id,position) VALUES($1,$2,0)',[highlight,highlightStory]);
  await expire(highlightStory,45);
  s=await snapshot(heldByHighlight);
  assert.equal(s.dry,'PROTECTED_STORY_OR_HIGHLIGHT');assert.equal(s.eligible,false);
  assert.equal(s.pre,'PROTECTED_STORY_OR_HIGHLIGHT');assert.equal(s.del.live_story_or_highlight,true);
  await denied("UPDATE basubasa_media_cleanup_queue SET state='tombstoned' WHERE media_id=$1",[heldByHighlight]);
  console.log('2/7 EXPIRED HIGHLIGHT: PROTECTED');
  // 3. An expired, unhighlighted Story passes eligibility only after 30d.
  await c.query('DELETE FROM story_highlight_items WHERE highlight_id=$1',[highlight]);
  s=await snapshot(heldByHighlight);
  assert.equal(s.dry,'CANDIDATE_ONLY');assert.equal(s.eligible,true);
  assert.equal(s.pre,'READY_FOR_FUTURE_CLEANUP');assert.equal(s.tomb.old_enough,true);
  assert.equal(s.tomb.live_story_or_highlight,false);assert.equal(s.del.recent_story,false);
  await c.query("UPDATE basubasa_media_cleanup_queue SET state='tombstoned' WHERE media_id=$1",[heldByHighlight]);
  console.log('3/7 EXPIRED + UNHIGHLIGHTED 45D: ELIGIBLE (NO DELETE EXECUTED)');
  // 4. Recently expired Story still has its 30-day safety buffer.
  const recent=await media(),recentStory=await story(recent);await expire(recentStory,1);
  s=await snapshot(recent);
  assert.equal(s.dry,'RETAIN_30_DAYS');assert.equal(s.eligible,false);
  assert.equal(s.pre,'RETAIN_30_DAYS');assert.equal(s.del.recent_story,true);
  console.log('4/7 RECENTLY EXPIRED STORY: RETAINED');
  // 5. A legal/admin hold is never counted as reclaimable storage.
  const hold=await media();await c.query(`INSERT INTO basubasa_media_cleanup_holds(media_id,reason)
     VALUES($1,'Stage3F transaction-only hold')`,[hold]);
  s=await snapshot(hold);
  assert.equal(s.dry,'PROTECTED_HOLD');assert.equal(s.eligible,false);
  assert.equal(s.pre,'PROTECTED_HOLD');assert.equal(s.del.active_hold,true);
  console.log('5/7 MEDIA HOLD: PROTECTED');
  // 6. Legacy allowlisted media is never reported as reclaimable.
  const legacy=await media();await c.query('INSERT INTO media_safety_legacy_local_allowlist(media_id) VALUES($1)',[legacy]);
  s=await snapshot(legacy);
  assert.equal(s.dry,'PROTECTED_LEGACY');assert.equal(s.eligible,false);
  assert.equal(s.pre,'PROTECTED_LEGACY');assert.equal(s.del.legacy_protected,true);
  console.log('6/7 LEGACY ALLOWLIST: PROTECTED');
  // 7. Fresh public delivery approval resets the retention clock.
  const approved=await media();await c.query(`UPDATE media_assets
     SET public_delivery_status='approved',public_delivery_approved_at=NOW() WHERE id=$1`,[approved]);
  s=await snapshot(approved);
  assert.equal(s.dry,'RETAIN_30_DAYS');assert.equal(s.eligible,false);
  assert.equal(s.pre,'RETAIN_30_DAYS');assert.equal(s.tomb.old_enough,false);
  console.log('7/7 RECENT APPROVAL: RETAINED');
  console.log('STAGE3F STORY/HIGHLIGHT RETENTION LIFECYCLE: 7/7 PASSED');
 }finally{
  await c.query('ROLLBACK').catch(()=>{});
  c.release();
  await pool.end();
  console.log('TEST FIXTURES ROLLED BACK; NO PHYSICAL DELETION');
 }
}
main().catch(error=>{
  console.error('STAGE3F LIFECYCLE VERIFICATION FAILED:',error.message);
  process.exitCode=1;
});
