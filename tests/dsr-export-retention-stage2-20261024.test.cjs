'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {sweepExpiredDsrExports} = require('../backend/services/dsrExportRetention');
function mock(o = {}) {
  const calls=[],releases=[];
  const client={
    query:async(sql, params)=>{
      calls.push({sql, params});
      if (o.failAt && sql.includes(o.failAt)) throw Error('synthetic_sql_failure');
      if (sql.includes('SELECT current_user')) return {rowCount:o.zeroIdentity?0:1, rows:[{
        current_role:o.role||'basubasa_dsr_export_worker',
        login_role:o.login||'basubasa_dsr_export_worker'
      }]};
      if (sql.includes('basubasa_dsr_export_cleanup_count(')) return {rowCount:1,rows:[{n:o.count??4}]};
      if (sql.includes('basubasa_dsr_export_cleanup_delete(')) return {rowCount:1,rows:[{n:o.deleted??4}]};
      return {rowCount:0,rows:[]};
    },
    release:e=>releases.push(e)
  };
  return {calls, releases, pool:{connect:async()=>{
    if(o.connectFail)throw Error('synthetic_connect_failure');return client;
  }}};
}
const q=(h,x)=>h.calls.filter(c=>c.sql.trim()===x).length;
const matches=(h,x)=>h.calls.filter(c=>c.sql.includes(x));
test('dry-run calls restricted count function without DELETE',async()=>{
  const h=mock({count:5});const r=await sweepExpiredDsrExports(h.pool,{limit:30,execute:false});
  assert.deepEqual(r,{mode:'DRY_RUN',eligibleAtMost:5,deleted:0});
  assert.equal(matches(h,'DELETE FROM').length,0);
  assert.deepEqual(matches(h,'basubasa_dsr_export_cleanup_count(')[0].params,[30]);
  assert.equal(q(h,'COMMIT'),1);assert.deepEqual(h.releases,[undefined]);
});
test('execution delegates bounded deletion to restricted definer function',async()=>{
  const h=mock({deleted:100});const r=await sweepExpiredDsrExports(h.pool,{limit:100,execute:true});
  assert.equal(r.deleted,100);assert.equal(r.mode,'EXECUTE');
  const statement=matches(h,'basubasa_dsr_export_cleanup_delete(')[0];
  assert.match(statement.sql,/SELECT public\.basubasa_dsr_export_cleanup_delete\(\$1::integer\) AS n/);
  assert.deepEqual(statement.params,[100]);
  assert.equal(matches(h,'DELETE FROM').length,0);
});
for(const [name,opts] of [
 ['web role',{role:'socialapp'}],
 ['web session using SET ROLE',{login:'socialapp'}],
 ['wrong worker',{role:'postgres'}],
 ['invalid identity result',{zeroIdentity:true}]
])test('untrusted worker rejected before accessing artifact table: '+name,async()=>{
  const h=mock(opts);
  await assert.rejects(sweepExpiredDsrExports(h.pool,{execute:true}),/Dedicated export worker authority required/);
  assert.equal(matches(h,'DELETE FROM').length,0);
  assert.equal(q(h,'ROLLBACK'),1);
  assert.ok(h.releases[0] instanceof Error);
});
for(const limit of [0,-1,101,1.5,NaN,Infinity,'100'])
  test('invalid batch limit refused before connection: '+String(limit),async()=>{
    const h=mock();await assert.rejects(sweepExpiredDsrExports(h.pool,{limit,execute:true}),/limit/);
    assert.equal(h.calls.length,0);
  });
test('invalid execute mode refused before connection',async()=>{
  const h=mock();await assert.rejects(sweepExpiredDsrExports(h.pool,{execute:'yes'}),/Explicit execute/);
  assert.equal(h.calls.length,0);
});
test('zero rows is safe and successful',async()=>{
 const h=mock({deleted:0});const r=await sweepExpiredDsrExports(h.pool,{execute:true});assert.equal(r.deleted,0);
});
test('unexpected deletion count fails, rolls back, poisons connection',async()=>{
  const h=mock({deleted:101});await assert.rejects(sweepExpiredDsrExports(h.pool,{execute:true}),/Unexpected bounded deletion count/);
  assert.equal(q(h,'COMMIT'),0);assert.equal(q(h,'ROLLBACK'),1);assert.ok(h.releases[0] instanceof Error);
});
test('unexpected dry-run count fails closed',async()=>{
  const h=mock({count:101});await assert.rejects(sweepExpiredDsrExports(h.pool,{execute:false}),/Unexpected bounded count/);
  assert.equal(q(h,'ROLLBACK'),1);
});
test('SQL delete error cannot commit and discards connection',async()=>{
 const h=mock({failAt:'basubasa_dsr_export_cleanup_delete('});
 await assert.rejects(sweepExpiredDsrExports(h.pool,{execute:true}),/synthetic_sql_failure/);
 assert.equal(q(h,'COMMIT'),0);assert.equal(q(h,'ROLLBACK'),1);assert.ok(h.releases[0] instanceof Error);
});
test('failed COMMIT acknowledgment never rolls back, never retries, discards connection',async()=>{
 const h=mock({failAt:'COMMIT'});await assert.rejects(sweepExpiredDsrExports(h.pool,{execute:true}),/synthetic_sql_failure/);
 assert.equal(q(h,'COMMIT'),1);assert.equal(q(h,'ROLLBACK'),0);assert.ok(h.releases[0] instanceof Error);
});
test('failed BEGIN never attempts rollback',async()=>{
 const h=mock({failAt:'BEGIN'});await assert.rejects(sweepExpiredDsrExports(h.pool),/synthetic_sql_failure/);
 assert.equal(q(h,'ROLLBACK'),0);assert.ok(h.releases[0] instanceof Error);
});
test('connect failure makes no database commands',async()=>{
 const h=mock({connectFail:true});await assert.rejects(sweepExpiredDsrExports(h.pool),/synthetic_connect_failure/);
 assert.equal(h.calls.length,0);assert.equal(h.releases.length,0);
});
test('no runtime scheduling, production configuration or network access in worker module',()=>{
 const src=fs.readFileSync(path.resolve(__dirname,'../backend/services/dsrExportRetention.js'),'utf8');
 assert.doesNotMatch(src,/require\(['"]\.\.\/db['"]\)/);
 assert.doesNotMatch(src,/dotenv|process\.env|https?\.request|\.listen\(/);
 assert.match(src,/session_user AS login_role/);
 assert.match(src,/basubasa_dsr_export_cleanup_delete/);
});
