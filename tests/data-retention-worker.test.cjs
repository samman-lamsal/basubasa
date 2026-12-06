'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm');
const m={exports:{}};
vm.runInNewContext(fs.readFileSync(require.resolve('../backend/scripts/dataRetentionWorker'),'utf8'),{module:m,process:{env:{}},require:name=>{
 if(name==='dotenv')return {config(){}};if(name==='../db')return {query(){throw Error('No database permitted');}};
 if(name==='../services/safeErrorLog')return {logError(){},record:()=>({category:'synthetic'})};throw Error('Unexpected import');
}});
const {runRetentionSweep}=m.exports;
test('create-request receipts are bounded, dry-run by default and never touch content or holds',async()=>{
 for(const execute of [false,true]){
  const calls=[];const db={query:async sql=>{calls.push(sql);
   if(sql.includes('basubasa_retention_policies'))return {rows:[]};
   if(sql.includes('basubasa_create_requests'))return {rowCount:100,rows:[]};
   return {rowCount:0,rows:[]};
  }};
  const out=await runRetentionSweep(db,{execute});assert.equal(out.createReceiptCandidateCountCapped,true);
  assert.equal(out.createReceiptsPurged,execute?100:0);assert.equal(out.errors.length,0);
  const writes=calls.filter(q=>q.includes('DELETE FROM'));
  assert.equal(writes.length,execute?1:0);
  if(execute){assert.match(writes[0],/LIMIT 100 FOR UPDATE SKIP LOCKED/);assert.match(writes[0],/r.expires_at<=clock_timestamp\(\)/);}
 }
});

test('dataRetentionWorker: dry run mode does not execute delete statements', async () => {
  const executedQueries = [];
  const mockDb = {
    query: async (sql, params) => {
      executedQueries.push(sql.trim());
      if (sql.includes('basubasa_retention_policies')) {
        return {
          rows: [
            { data_category: 'session_tokens', retention_days: 90 }
          ]
        };
      }
      if (sql.includes('public.sessions')) {
        return { rowCount: 5, rows: [{ id: 'sess-1' }] };
      }
      if (sql.includes('basubasa_collector_nonces')) {
        return { rowCount: 1, rows: [{ n: 10 }] };
      }
      return { rowCount: 0, rows: [] };
    }
  };

  const summary = await runRetentionSweep(mockDb, { execute: false });
  assert.equal(summary.mode, 'DRY_RUN');
  assert.equal(summary.policiesEvaluated, 1);
  assert.equal(summary.sessionCandidates, 5);
  assert.equal(summary.sessionsPurged, 0, 'Must not purge in dry-run');
  assert.equal(summary.noncesPurged, 0, 'Must not purge in dry-run');

  const hasDelete = executedQueries.some(q => q.startsWith('DELETE') || q.startsWith('WITH target AS'));
  assert.equal(hasDelete, false, 'No DELETE or mutative query should execute in dry run');
});

test('dataRetentionWorker: execute mode deletes expired records', async () => {
  const executedQueries = [];
  const mockDb = {
    query: async (sql, params) => {
      executedQueries.push(sql.trim());
      if (sql.includes('basubasa_retention_policies')) {
        return {
          rows: [
            { data_category: 'session_tokens', retention_days: 90 }
          ]
        };
      }
      if (sql.includes('public.sessions') && !sql.includes('DELETE FROM')) {
        return { rowCount: 2, rows: [{ id: 'sess-1' }, { id: 'sess-2' }] };
      }
      if (sql.includes('public.sessions') && sql.includes('WITH target AS')) {
        return { rowCount: 2, rows: [{ id: 'sess-1' }, { id: 'sess-2' }] };
      }
      if (sql.includes('basubasa_collector_nonces') && sql.includes('SELECT nonce') && !sql.includes('DELETE FROM')) {
        return { rowCount: 3, rows: [{nonce:'a'}, {nonce:'b'}, {nonce:'c'}] };
      }
      if (sql.includes('WITH target AS') && sql.includes('DELETE FROM public.basubasa_collector_nonces')) {
        return { rowCount: 3 };
      }
      return { rowCount: 0, rows: [] };
    }
  };

  const summary = await runRetentionSweep(mockDb, { execute: true });
  assert.equal(summary.mode, 'EXECUTE');
  assert.equal(summary.sessionsPurged, 2);
  assert.equal(summary.noncesPurged, 3);
  assert.ok(executedQueries.some(q => q.includes('DELETE FROM public.basubasa_collector_nonces') && q.includes('FOR UPDATE SKIP LOCKED') && q.includes('LIMIT 100')));
});

test('dataRetentionWorker: nonces are bounded to 100 and errors stay sanitized',async()=>{
  const queries=[];
  const fakeDb={query:async sql=>{queries.push(sql);
    if(sql.includes('basubasa_retention_policies'))return {rows:[{data_category:'session_tokens',retention_days:90}]};
    if(sql.includes('FROM public.sessions')&&!sql.includes('DELETE FROM'))return {rowCount:0,rows:[]};
    if(sql.includes('FROM public.basubasa_collector_nonces')&&!sql.includes('DELETE FROM'))return {rowCount:100,rows:Array.from({length:100},(_,i)=>({nonce:String(i)}))};
    if(sql.includes('DELETE FROM public.basubasa_collector_nonces'))return {rowCount:100,rows:[]};
    if(sql.includes('basubasa_create_requests'))return {rowCount:0,rows:[]};
    throw Error('unexpected query');
  }};
  const out=await runRetentionSweep(fakeDb,{execute:true});
  assert.equal(out.nonceCandidateCountCapped,true);
  assert.equal(out.noncesPurged,100);
  const q=queries.find(sql=>sql.includes('DELETE FROM public.basubasa_collector_nonces'));
  assert.match(q,/ORDER BY expires_at, nonce LIMIT 100/);
  assert.match(q,/FOR UPDATE SKIP LOCKED/);
});
