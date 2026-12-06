'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {deleteOne}=require('../backend/services/accountDeletionSafe');
function fixture({fail,rollbackFail=false,releaseFail=false,defer=false}={}){
 const original=new Error('original failure'),rollback=new Error('rollback failure'),calls=[],releases=[];
 const client={async query(sql){calls.push(sql);
  if(sql.includes('AS installed'))return {rowCount:1,rows:[{installed:false}]}; /* round 6: HIDE migration absent here */
  if(sql===fail)throw original;
  if(sql==='ROLLBACK'&&rollbackFail)throw rollback;
  if(sql==='BEGIN'||sql==='COMMIT'||sql==='ROLLBACK'||sql.startsWith('SET LOCAL'))return {rows:[],rowCount:0};
  if(sql.includes('SELECT id FROM accounts'))return {rows:defer?[]:[{id:'subject'}],rowCount:defer?0:1};
  if(sql.includes('FROM media_assets WHERE owner_account_id')||sql.startsWith('SELECT id FROM public.'))return {rows:[],rowCount:0};
  if(sql.includes('AS blocked'))return {rows:[{blocked:false}],rowCount:1};
  if(sql.includes('DELETE FROM accounts'))return {rows:[{id:'subject'}],rowCount:1};
  if(/DELETE FROM (story_video_uploads|stories|reels|posts)/.test(sql))return {rows:[],rowCount:0};
  throw new Error('Unexpected query '+sql);
 },release(error){releases.push(error);if(releaseFail)throw new Error('release failure');}};
 return {run:()=>deleteOne({connect:async()=>client},'subject'),original,rollback,calls,releases};
}
test('failed BEGIN discarded and original error preserved despite release failure',async()=>{const f=fixture({fail:'BEGIN',releaseFail:true});await assert.rejects(f.run(),e=>e===f.original);assert.deepEqual(f.calls,['BEGIN']);assert.deepEqual(f.releases,[f.original]);});
test('uncertain COMMIT never rolled back or retried',async()=>{const f=fixture({fail:'COMMIT'});await assert.rejects(f.run(),e=>e===f.original);assert.equal(f.calls.at(-1),'COMMIT');assert.equal(f.calls.filter(s=>s==='COMMIT').length,1);assert.ok(!f.calls.includes('ROLLBACK'));assert.deepEqual(f.releases,[f.original]);});
test('successful commit is released exactly once without rollback',async()=>{const f=fixture();assert.equal(await f.run(),'DELETED_QUEUED_0');assert.equal(f.calls.at(-1),'COMMIT');assert.deepEqual(f.releases,[undefined]);});
test('deferral with failed rollback discarded and never reported successful',async()=>{const f=fixture({defer:true,rollbackFail:true,releaseFail:true});await assert.rejects(f.run(),e=>e.code==='ACCOUNT_DELETION_ROLLBACK_FAILED');assert.deepEqual(f.releases,[f.rollback]);assert.equal(f.calls.filter(s=>s==='ROLLBACK').length,1);});
test('ordinary failure preserves original while failed rollback discards',async()=>{const f=fixture({fail:"SET LOCAL lock_timeout = '3s'",rollbackFail:true,releaseFail:true});await assert.rejects(f.run(),e=>e===f.original);assert.deepEqual(f.releases,[f.rollback]);assert.equal(f.calls.filter(s=>s==='ROLLBACK').length,1);});
