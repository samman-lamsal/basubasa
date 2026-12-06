'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const run = require('../backend/services/rightsReviewTransaction');

const calls = [];
function mock({failSql, failAt, failError}={}) {
  const release = [];
  const sql=[];
  let index=0;
  const client = {
    async query(q) {
      const name = q.split(' ')[0];
      sql.push(name);
      index++;
      if ((failSql && failSql === name) || (failAt && failAt === index))
        throw failError || Object.assign(new Error(name+' failed'),{code:'08006'});
      return {rowCount: 1};
    },
    release(err) { release.push(err); }
  };
  return {pool:{async connect(){return client;}},sql,release};
}

test('copyright success commits before release',async()=>{
  const m=mock();const expected={http:201,json:{success:true}};
  assert.equal(await run(m.pool,async()=>expected,'rollback'),expected);
  assert.deepEqual(m.sql,['BEGIN','SET','COMMIT']);assert.deepEqual(m.release,[null]);
});
test('Reel audio success commits before release',async()=>{
  const m=mock(); const result={status:201};
  assert.equal(await run(m.pool,async()=>result,'abort'),result);
  assert.deepEqual(m.sql,['BEGIN','SET','COMMIT']);assert.deepEqual(m.release,[null]);
});
for(const [prop,name] of [['rollback','copyright'],['abort','audio']]){
  test(name+' business rejection does not commit',async()=>{
    const m=mock(); const r={[prop]:true,code:409};
    assert.equal(await run(m.pool,async()=>r,prop),r);
    assert.deepEqual(m.sql,['BEGIN','SET','ROLLBACK']);assert.deepEqual(m.release,[null]);
  });
}
test('callback failure rolls back and returns healthy client',async()=>{
  const m=mock(); const thrown=new Error('application failure');
  await assert.rejects(run(m.pool,async()=>{throw thrown;},'rollback'),e=>e===thrown);
  assert.deepEqual(m.sql,['BEGIN','SET','ROLLBACK']); assert.deepEqual(m.release,[null]);
});
test('failed rollback discards client, retaining original exception',async()=>{
  const rollbackError=new Error('rollback failed'), thrown=new Error('original');
  const m=mock({failSql:'ROLLBACK',failError:rollbackError});
  await assert.rejects(run(m.pool,async()=>{throw thrown;},'abort'),e=>e===thrown);
  assert.deepEqual(m.release,[rollbackError]);
});
test('uncertain COMMIT discards client even when rollback is not attempted',async()=>{
  const e=new Error('uncertain commit');const m=mock({failSql:'COMMIT',failError:e});
  await assert.rejects(run(m.pool,async()=>({status:201}),'abort'),err=>err===e);
  assert.deepEqual(m.sql,['BEGIN','SET','COMMIT']);assert.deepEqual(m.release,[e]);
});
test('failed explicit business rollback discards client',async()=>{
  const e=new Error('rollback uncertain');const m=mock({failSql:'ROLLBACK',failError:e});
  await assert.rejects(run(m.pool,async()=>({abort:true,status:409}),'abort'),err=>err===e);
  assert.deepEqual(m.sql,['BEGIN','SET','ROLLBACK']);assert.deepEqual(m.release,[e]);
});
test('BEGIN failure discards connection',async()=>{
  const e=new Error('begin uncertain');const m=mock({failSql:'BEGIN',failError:e});
  await assert.rejects(run(m.pool,async()=>({}),'abort'),err=>err===e);
  assert.deepEqual(m.sql,['BEGIN']);assert.deepEqual(m.release,[e]);
});
test('SET failure triggers rollback',async()=>{
  const e=new Error('set failed');const m=mock({failSql:'SET',failError:e});
  await assert.rejects(run(m.pool,async()=>({}),'abort'),err=>err===e);
  assert.deepEqual(m.sql,['BEGIN','SET','ROLLBACK']);assert.deepEqual(m.release,[null]);
});
test('missing callback result fails closed with rollback',async()=>{
  const m=mock();
  await assert.rejects(run(m.pool,async()=>undefined,'abort'),/return an outcome/);
  assert.deepEqual(m.sql,['BEGIN','SET','ROLLBACK']);assert.deepEqual(m.release,[null]);
});
test('malformed abort flag fails closed instead of committing',async()=>{
  const m=mock();
  await assert.rejects(run(m.pool,async()=>({abort:'yes'}),'abort'),/must be boolean/);
  assert.deepEqual(m.sql,['BEGIN','SET','ROLLBACK']);assert.deepEqual(m.release,[null]);
});
test('wrong transaction setup rejected before checking out a client',async()=>{
  const m=mock();
  await assert.rejects(run(m.pool,async()=>({}), 'something_else'),TypeError);
  assert.deepEqual(m.sql,[]);assert.deepEqual(m.release,[]);
});

test('release failure never replaces the original rights mutation failure',async()=>{
 const original=Error('original audit error');let releases=0;
 const client={query:async()=>({}),release(){releases++;throw Error('release failed');}};
 await assert.rejects(run({connect:async()=>client},async()=>{throw original;},'abort'),e=>e===original);
 assert.equal(releases,1);
});
test('two rights routes share hardened transaction helper',()=>{
  const root=path.resolve(__dirname,'../backend/routes');
  for(const route of ['copyright.js','reelAudioRights.js']){
    const s=fs.readFileSync(path.join(root,route),'utf8');
    assert.match(s,/require\('\.\.\/services\/rightsReviewTransaction'\)/);
    assert.match(s,/return rightsReviewTransaction\(pool,/);
    assert.doesNotMatch(s,/client\.query\('ROLLBACK'\)\.catch\(\(\)=>\{\}\)/);
  }
});
