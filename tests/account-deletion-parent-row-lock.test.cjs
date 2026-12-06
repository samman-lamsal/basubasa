'use strict';
// The database-blocking semantics are verified separately in isolated PG18.
// This suite checks the source integration, ordering, fail-closed behavior,
// and rollback of the account-deletion parent-lock boundary using a fake client.
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const source=path.resolve(__dirname,'../backend/services/accountDeletionSafe.js');
const accountId='11111111-1111-4111-8111-111111111111';
function run({count=0,bad=false,throws=false}={}) {
 const queries=[], released=[];
 const client={async query(sql,params){
  queries.push({sql,params});
  if(sql.includes('AS installed'))return {rowCount:1,rows:[{installed:false}]}; /* round 6: HIDE migration absent here */
  if (sql==='BEGIN'||sql==='ROLLBACK'||sql==='COMMIT'||sql.startsWith('SET LOCAL'))return {rows:[]};
  if(sql.includes('SELECT id FROM accounts WHERE id=$1'))return {rowCount:1,rows:[{id:accountId}]};
  if(sql.includes('FROM media_assets WHERE owner_account_id=$1'))return {rowCount:0,rows:[]};
  if(/^SELECT id FROM public\.(posts|reels|comments|reel_comments|stories|story_highlights|anonymous_aliases) WHERE account_id=\$1 /.test(sql)){
   if(throws)throw Error('parent-scan-failed');
   return bad? {rowCount:0}: {rowCount:count,rows:Array.from({length:count},()=>({id:accountId}))};
  }
  if(sql.includes('FROM moderation_actions'))return {rows:[{blocked:true}]};
  throw Error('Unexpected SQL: '+sql);
 },release:e=>released.push(e)};
 const mod={exports:{}};
 vm.runInNewContext(fs.readFileSync(source,'utf8'),{
  module:mod,Buffer,require(name){
   if(name==='./mediaCleanupStorage')return {validateCleanupTarget(){throw Error('unexpected storage validation')}};
   if(name==='./identitySchemaReadiness')return {IDENTITY_SCHEMA_READY:false,IDENTITY_WRITERS_READY:false};
   if(name==='./commentV2AccountScopedGate')return async()=>{throw Error('UNEXPECTED_OPEN_GATE_LOCK')};
   throw Error('unexpected require '+name);
  }
 });
 return {queries,released,run:()=>mod.exports.deleteOne({connect:async()=>client},accountId)};
}
const order=['posts','reels','comments','reel_comments','stories','story_highlights','anonymous_aliases'];
test('every FK reference parent is locked, in deterministic order, before cross-account checks',async()=>{
 const h=run();assert.equal(await h.run(),'DEFERRED_MODERATOR_AUDIT_RESTRICT');
 const locks=h.queries.filter(x=>x.sql.startsWith('SELECT id FROM public.'));
 assert.equal(locks.length,order.length);
 for(let i=0;i<order.length;i++){
  assert.match(locks[i].sql,new RegExp('^SELECT id FROM public\\.'+order[i]+' WHERE account_id=\\$1 ORDER BY id LIMIT 1001 FOR UPDATE$'));
  assert.equal(locks[i].params[0],accountId);
 }
 const scanAt=h.queries.findIndex(x=>x.sql.includes('FROM moderation_actions'));
 assert(scanAt>h.queries.findIndex(x=>x.sql.startsWith('SELECT id FROM public.anonymous_aliases')));
 assert.equal(h.queries.at(-1).sql,'ROLLBACK');
 assert.equal(h.released[0],undefined);
});
test('oversized parent sets defer before evaluating safety blockers or changing rows',async()=>{
 const h=run({count:1001});assert.equal(await h.run(),'DEFERRED_CASCADE_PARENT_LOCK_SET_TOO_LARGE');
 assert.equal(h.queries.some(x=>x.sql.includes('FROM moderation_actions')),false);
 assert.equal(h.queries.at(-1).sql,'ROLLBACK');
 assert.equal(h.queries.some(x=>/^DELETE |^INSERT /i.test(x.sql)),false);
});
test('unverifiable parent-lock result defers without attempting deletion',async()=>{
 const h=run({bad:true});assert.equal(await h.run(),'DEFERRED_CASCADE_PARENT_LOCK_RESULT_UNVERIFIED');
 assert.equal(h.queries.at(-1).sql,'ROLLBACK');
});
test('parent lock SQL errors abort and rollback the complete transaction',async()=>{
 const h=run({throws:true});await assert.rejects(h.run(),/parent-scan-failed/);
 assert.equal(h.queries.at(-1).sql,'ROLLBACK');
 assert.equal(h.released.length,1);
});
