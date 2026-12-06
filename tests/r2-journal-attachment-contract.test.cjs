'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {makeJournal}=require('../review_proposals/r2UploadJournalDb_REVIEW_ONLY.cjs');
const transaction=require('../backend/services/rightsReviewTransaction');
const ID='2aae8f43-83e3-4d81-9fcd-3b15ac7259c8';
const MEDIA='8f96d955-cc3e-4d86-b877-531bd279e09f';
const operations=[
 ['reserve','reserved',(j)=>j.reserve({attemptId:ID})],
 ['start','possibly_written',(j)=>j.markPossiblyWritten(ID)],
 ['verify','verified',(j)=>j.markVerified(ID,'synthetic-etag',47)],
 ['reconcile','reconcile_required',(j)=>j.markNeedsReconciliation(ID)],
 ['attach','attached',(j,db)=>j.confirmAttachedInTransaction(db,ID,MEDIA)]
];
for(const [name,state,invoke] of operations){
 test(`${name}: validates returned attempt and exact state`,async()=>{
  const row={attempt_id:ID,state};const db={async query(){return {rowCount:1,rows:[row]};}};
  assert.strictEqual(await invoke(makeJournal(db),db),row);
 });
 for(const [label,result] of [
  ['missing row',{rowCount:1,rows:[]}],
  ['foreign attempt',{rowCount:1,rows:[{attempt_id:MEDIA,state}]}],
  ['wrong state',{rowCount:1,rows:[{attempt_id:ID,state:'wrong'}]}],
  ['extra row',{rowCount:1,rows:[{attempt_id:ID,state},{attempt_id:ID,state}]}],
  ['zero rows',{rowCount:0,rows:[]}]
 ]) test(`${name}: rejects ${label} without accepting receipt`,async()=>{
  const db={async query(){return result;}};
  await assert.rejects(invoke(makeJournal(db),db),e=>e.code==='R2_UPLOAD_JOURNAL_STATE_CONFLICT');
 });
 test(`${name}: preserves database error separately from identity conflict`,async()=>{
  const error=Object.assign(new Error('synthetic permission denial'),{code:'42501'});
  const db={async query(){throw error;}};
  await assert.rejects(invoke(makeJournal(db),db),e=>e===error);
 });
}
test('attachment query binds storage identity, content type, ready/private state and deletion',async()=>{
 let sql,params;
 const client={async query(q,p){sql=q;params=p;return {rowCount:1,rows:[{attempt_id:ID,state:'attached'}]};}};
 const journal=makeJournal({query(){assert.fail('pool must not be used');}});
 await journal.confirmAttachedInTransaction(client,ID,MEDIA);
 assert.deepEqual(params,[ID,MEDIA]);
 for(const fragment of ["j.state='verified'","m.storage_provider='r2'",
 'm.object_key=j.object_key','m.size_bytes=j.expected_bytes',
 'm.owner_account_id=j.owner_account_id','m.mime_type=j.content_type',
 "m.status='ready'","m.public_delivery_status='pending'",'m.deleted_at IS NULL'])
  assert.ok(sql.includes(fragment),fragment);
});
test('unconfirmed attachment rolls back on the same client without success or second transaction',async()=>{
 const events=[];const client={async query(sql){events.push(sql);
  if(sql.startsWith('UPDATE'))return {rowCount:1,rows:[{attempt_id:MEDIA,state:'attached'}]};
  return {rowCount:1,rows:[]};},release(error){events.push(error?'discard':'release');}};
 const pool={async connect(){events.push('connect');return client;},query(){assert.fail('pool query forbidden');}};
 const journal=makeJournal(pool);
 await assert.rejects(transaction(pool,async c=>{
  assert.strictEqual(c,client);
  await c.query('synthetic-media-insert');
  await journal.confirmAttachedInTransaction(c,ID,MEDIA);
  return {abort:false};
 },'abort'),e=>e.code==='R2_UPLOAD_JOURNAL_STATE_CONFLICT');
 assert.equal(events.includes('COMMIT'),false);
 assert.equal(events.filter(x=>x==='connect').length,1);
 assert.deepEqual(events.slice(-2),['ROLLBACK','release']);
});
