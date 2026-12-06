'use strict';
// Round 7: offline fences of the trusted DSR export job runner (PG18 acceptance: tools/final-backend-pg18-20261102/dsr-worker.cjs).
const test=require('node:test'),assert=require('node:assert/strict');
const {runDsrExportJob,EXPORT_SCHEMA}=require('../backend/services/dsrExportWorker');
const id='11111111-1111-4111-8111-111111111111',acct='22222222-2222-4222-8222-222222222222';
const neverPool={connect:async()=>{throw Error('MUST_NOT_CONNECT');},query:async()=>{throw Error('MUST_NOT_QUERY');}};
const other={connect:async()=>{throw Error('MUST_NOT_CONNECT');},query:async()=>{throw Error('MUST_NOT_QUERY');}};
const coverage={inventoryBytes:Buffer.from('{}'),approvedInventorySha256:'0'.repeat(64),sourcePins:{}};
test('export schema identifier is the v1 export schema',()=>assert.equal(EXPORT_SCHEMA,'basubasa-dsr-export-v1'));
test('reader and writer must be distinct pools, before any connection',async()=>{
  await assert.rejects(runDsrExportJob({readerPool:neverPool,writerPool:neverPool,requestId:id,accountId:acct,coverage}),e=>e.code==='DSR_JOB_INVALID');
});
test('invalid request or account identity is refused before any connection',async()=>{
  for(const [r,a] of [['x',acct],[id,'y'],[undefined,acct]])
    await assert.rejects(runDsrExportJob({readerPool:neverPool,writerPool:other,requestId:r,accountId:a,coverage}),e=>e.code==='DSR_JOB_INVALID');
});
test('missing approved coverage inventory is refused before any connection',async()=>{
  for(const c of [undefined,{},{...coverage,inventoryBytes:'not-a-buffer'},{...coverage,sourcePins:null}])
    await assert.rejects(runDsrExportJob({readerPool:neverPool,writerPool:other,requestId:id,accountId:acct,coverage:c}),e=>e.code==='DSR_APPROVED_INVENTORY_REQUIRED');
});
