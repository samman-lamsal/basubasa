'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { admitStoryReportEvidence } = require('../backend/services/storyReportEvidenceAdmission');

const STORY = '11111111-1111-4111-8111-111111111111';
const MEDIA = '22222222-2222-4222-8222-222222222222';
const OWNER = '33333333-3333-4333-8333-333333333333';

function fakeTx({queue, mediaStatus='ready', mediaDeletedAt=null, storyMedia=MEDIA,
  storyOwner=OWNER, cleanupError=null} = {}) {
  const calls=[];
  return {
    calls,
    async query(sql, params) {
      calls.push({sql, params});
      if (/SELECT media_id FROM public\.stories WHERE/.test(sql)) {
        return {rowCount:1, rows:[{media_id:MEDIA}]};
      }
      if (/SELECT id, owner_account_id, deleted_at, status FROM public\.media_assets/.test(sql)) {
        return {rowCount:1, rows:[{id:MEDIA, owner_account_id:OWNER, deleted_at:mediaDeletedAt, status:mediaStatus}]};
      }
      if (/SELECT id, account_id, media_id FROM public\.stories/.test(sql)) {
        return {rowCount:1, rows:[{id:STORY, account_id:storyOwner, media_id:storyMedia}]};
      }
      if (/FROM public\.basubasa_media_cleanup_queue/.test(sql)) {
        if (cleanupError) throw cleanupError;
        // A real database applies the SQL WHERE clause. This simulation makes
        // historical denylist behavior observable without opening PostgreSQL.
        if (queue === undefined || queue === null) return {rowCount:0, rows:[]};
        const states = Array.from(sql.match(/state IN \(([^)]+)\)/)?.[1]?.matchAll(/'([^']+)'/g) || [], m=>m[1]);
        if (states.length && !states.includes(queue)) return {rowCount:0, rows:[]};
        return {rowCount:1, rows:[{state:queue, media_id:MEDIA}]};
      }
      throw new Error('Unexpected query (no real database): '+sql.slice(0,120));
    }
  };
}

for (const state of [undefined, 'candidate', 'held']) {
  test(`ordinary report allowed with queue=${String(state)}`, async () => {
    const client=fakeTx({queue:state});
    const result=await admitStoryReportEvidence(client,STORY);
    assert.equal(result.allowed,true);
    assert.equal(result.mediaId,MEDIA);
    assert.equal(result.ownerId,OWNER);
    assert.equal(client.calls.length,4);
    assert.match(client.calls[3].sql,/SELECT state FROM public\.basubasa_media_cleanup_queue/);
  });
}
for (const state of ['tombstoned','retry','complete','uncertain','unrecognized_future_state']) {
  test(`advanced/unknown cleanup state ${state} cannot authorize report`,async () => {
    const client=fakeTx({queue:state});
    const result=await admitStoryReportEvidence(client,STORY);
    assert.deepEqual(result,{allowed:false,reason:'MEDIA_CLEANUP_ALREADY_ADVANCED'});
    assert.equal(client.calls.length,4);
  });
}
test('media not ready cannot reach cleanup admission', async () => {
  const client=fakeTx({queue:'candidate',mediaStatus:'processing'});
  assert.equal((await admitStoryReportEvidence(client,STORY)).allowed,false);
  assert.equal(client.calls.length,2);
});
test('story/media provenance mismatch cannot reach cleanup admission',async () => {
  const client=fakeTx({queue:'candidate', storyMedia:OWNER});
  assert.deepEqual(await admitStoryReportEvidence(client,STORY),{allowed:false,reason:'STORY_CHANGED'});
  assert.equal(client.calls.length,3);
});
test('database read failure propagates and never grants permission',async () => {
  const client=fakeTx({queue:'candidate',cleanupError:Object.assign(new Error('query failed'),{code:'42501'})});
  await assert.rejects(admitStoryReportEvidence(client,STORY),{code:'42501'});
});
test('invalid request rejected without database access',async()=>{
  const client=fakeTx({});
  await assert.rejects(admitStoryReportEvidence(client,'not-a-uuid'),TypeError);
  assert.equal(client.calls.length,0);
});
