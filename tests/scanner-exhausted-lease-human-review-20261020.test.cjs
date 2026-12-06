"use strict";
const test = require('node:test');
const assert = require('node:assert/strict');
const {recoverExpiredProcessingLeases} = require('../backend/services/mediaSafetyLeaseRecovery.js');

function fakeDb(count = 1) {
  const calls=[];
  return {
    calls,
    async query(sql, params) {
      calls.push({sql, params});
      return {rowCount:count,rows:[]};
    }
  };
}
for (const kind of ['image','video']) {
  test(`${kind}: exhausted expired processing leases move to human review, never clear`, async () => {
    const db = fakeDb(2);
    assert.equal(await recoverExpiredProcessingLeases(db,kind, 7), 2);
    const [{sql,params}] = db.calls;
    assert.deepEqual(params,[kind,7]);
    assert.match(sql,/SET status = 'review'/);
    assert.doesNotMatch(sql,/SET status = '(?:clear|blocked|error)'/);
    assert.match(sql,/last_error_code = 'LeaseExpiredRetriesExhausted'/);
    assert.match(sql,/model_provider = NULL/);
    assert.match(sql,/model_version = NULL/);
    assert.match(sql,/result_summary = '\{\}'::jsonb/);
    assert.match(sql,/completed_at = NOW\(\)/);
    assert.match(sql,/lease_expires_at = NULL/);
    assert.match(sql,/m\.media_type = \$1::varchar/);
    assert.match(sql,/j\.attempts >= 3/);
    assert.match(sql,/j\.lease_expires_at < NOW\(\)/);
    assert.match(sql,/FOR UPDATE OF j SKIP LOCKED/);
    assert.match(sql,/LIMIT \$2::integer/);
    // Recheck after lock to avoid claiming a job another worker just processed.
    assert.match(sql,/WHERE j\.media_id = e\.media_id\s+AND j\.status = 'processing'/);
    assert.doesNotMatch(sql,/public_delivery|UPDATE media_assets|media_delivery_reviews|model_provider = 'openai'/);
  });
}
test('nothing expired is a successful no-op',async()=>{
  const db=fakeDb(0);
  assert.equal(await recoverExpiredProcessingLeases(db,'video'),0);
  assert.deepEqual(db.calls[0].params,['video',25]);
});
test('invalid media type rejects before touching DB',async()=>{
  const db=fakeDb();
  for(const value of ['reel','story','',null,undefined,{}]) {
    await assert.rejects(recoverExpiredProcessingLeases(db,value),TypeError);
  }
  assert.equal(db.calls.length,0);
});
test('recovery batch outside safe range rejects before touching DB',async()=>{
  const db=fakeDb();
  for(const limit of [0,-1,26,1.2,NaN,'5',null]){
    await assert.rejects(recoverExpiredProcessingLeases(db,'image',limit),RangeError);
  }
  assert.equal(db.calls.length,0);
});
test('database errors propagate without fabricating completed review',async()=>{
  const denied=Object.assign(new Error('permission denied'),{code:'42501'});
  const db={query:async()=>{throw denied;}};
  await assert.rejects(recoverExpiredProcessingLeases(db,'video'),e=>e===denied);
});
