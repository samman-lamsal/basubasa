'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fetchDsrExport } = require('../backend/services/dsrExportDelivery');

const user = {
  id: '11111111-1111-4111-8111-111111111111',
  sessionId: '22222222-2222-4222-8222-222222222222',
  authVersion: 5
};
const requestId = '33333333-3333-4333-8333-333333333333';
const payload = Buffer.from('SYNTHETIC_TEST_PRIVATE_EXPORT');

function makeHarness({expiredAfterCap=false, finalSqlFails=false}={}) {
  const trace=[], releases=[];
  let capCount=0;
  const client={
    async query(sql,params) {
      trace.push({type:'query',sql,params});
      if(sql.includes('FROM public.accounts')) return {
        rowCount:1,rows:[{id:user.id,status:'active',auth_version:5,email_verified_at:'2026-10-01'}]
      };
      if(sql.includes('JOIN public.basubasa_dsr_export_artifacts')) return {
        rowCount:1,rows:[{encrypted_payload:Buffer.from('test')}]
      };
      if(sql.includes('FROM public.basubasa_dsr_export_artifacts')) {
        if(finalSqlFails) throw Error('SYNTHETIC_FINAL_READ_FAILURE');
        return {rowCount:expiredAfterCap?0:1,rows:expiredAfterCap?[]:[{'?column?':1}]};
      }
      return {rowCount:1,rows:[]};
    },
    release(err){releases.push(err)}
  };
  const run=()=>fetchDsrExport({
    pool:{connect:async()=>client},user,requestId,
    capabilityRead:async()=>{
      capCount++;
      trace.push({type:'capability',count:capCount});
      return {outcome:'ok',account:{auth_version:5,status:'active',email_verified_at:'2026-10-01'}};
    },
    accountLocks:async()=>trace.push({type:'lock'}),
    open:()=>payload
  });
  return {run,trace,releases,get capCount(){return capCount}};
}

test('final wall-clock expiry query executes after second session validation, before commit', async()=>{
  const h=makeHarness();
  assert.equal(await h.run(),payload);
  const caps=h.trace.map((v,i)=>v.type==='capability'?i:-1).filter(i=>i!==-1);
  assert.equal(caps.length,2);
  const finalIndex=h.trace.findIndex(v=>v.type==='query'&&v.sql.includes('FROM public.basubasa_dsr_export_artifacts')&&!v.sql.includes('JOIN'));
  const commitIndex=h.trace.findIndex(v=>v.sql==='COMMIT');
  assert.ok(finalIndex>caps[1]);
  assert.ok(commitIndex>finalIndex);
  const stmt=h.trace[finalIndex];
  assert.match(stmt.sql,/expires_at\s*>\s*clock_timestamp\(\)/);
  assert.deepEqual(stmt.params,[requestId,user.id]);
  assert.deepEqual(h.releases,[undefined]);
});

test('expiry during final signed-session check fails closed with 409 and no plaintext or COMMIT',async()=>{
  const h=makeHarness({expiredAfterCap:true});
  await assert.rejects(h.run(),e=>e.status===409&&e.message==='Export unavailable or expired');
  assert.equal(h.capCount,2);
  assert.equal(h.trace.filter(v=>v.sql==='COMMIT').length,0);
  assert.equal(h.trace.filter(v=>v.sql==='ROLLBACK').length,1);
  assert.equal(h.releases.length,1);
  assert.ok(h.releases[0] instanceof Error);
});

test('final expiry query failure rolls back and discards the connection',async()=>{
  const h=makeHarness({finalSqlFails:true});
  await assert.rejects(h.run(),/SYNTHETIC_FINAL_READ_FAILURE/);
  assert.equal(h.trace.filter(v=>v.sql==='COMMIT').length,0);
  assert.equal(h.trace.filter(v=>v.sql==='ROLLBACK').length,1);
  assert.ok(h.releases[0] instanceof Error);
});

test('production source never relies solely on transaction timestamp for final expiry',()=>{
  const source=fs.readFileSync(path.join(__dirname,'../backend/services/dsrExportDelivery.js'),'utf8');
  assert.match(source,/const stillLive=await client\.query/);
  assert.match(source,/expires_at > clock_timestamp\(\)/);
  assert.match(source,/if\(stillLive\.rowCount!==1\)/);
});
