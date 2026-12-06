'use strict';
// Synthetic transaction contract tests ONLY. No PG18, network, R2, or production.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const file = process.env.BASUBASA_CHILD_SAFETY_SERVICE_FILE ||
  path.join(__dirname, '..', 'backend', 'services', 'childSafetyService.js');
const source = fs.readFileSync(file, 'utf8');
const mod = { exports: {} };
vm.runInNewContext(source, {
  module:mod,
  exports:mod.exports,
  require(name) {
    if (name === './safeErrorLog') return {logError() {}};
    if (name === './agePolicy') return {ageState() {return {};}, canAccess() {return false;}};
    throw new Error('Unexpected require: '+name);
  }
}, {filename: file});
const create = mod.exports.createChildSafetyReport;

const OWNER = '11111111-1111-4111-8111-111111111111';
const POST = '22222222-2222-4222-8222-222222222222';
const MEDIA = '33333333-3333-4333-8333-333333333333';
const OTHER = '44444444-4444-4444-8444-444444444444';
const INCIDENT = '55555555-5555-4555-8555-555555555555';

function mock(options={}) {
  const calls=[]; let connectCount=0;let releaseCount=0;
  const client={
    async query(sql, params=[]) {
      const q=String(sql).replace(/\s+/g,' ').trim();
      calls.push({q,params});
      if(q.startsWith('SELECT media_id FROM public.posts')) {
        if(options.postMissing) return {rowCount:0,rows:[]};
        return {rowCount:1, rows:[{media_id:options.attached===undefined?MEDIA:options.attached}]};
      }
      if(q.startsWith('INSERT INTO public.basubasa_child_safety_reports')){
        return {rowCount:1,rows:[{id:INCIDENT}]};
      }
      if(q.startsWith('INSERT INTO public.basubasa_media_cleanup_holds')){
        if(options.holdFails)throw Object.assign(new Error('synthetic hold unavailable'),{code:'23514'});
        return {rowCount:1,rows:[{media_id:params[0],reason:'child_safety_investigation',expires_at:null}]};
      }
      return {rowCount:1,rows:[]};
    },
    release() { releaseCount++; }
  };
  return {calls,
    pool:{async connect(){connectCount++;return client;}},
    counts:()=>({connectCount,releaseCount}),
    queries:(str)=>calls.filter(c=>c.q.includes(str))
  };
}
function args(mediaId,more={}) {
  const base={detectedBy:'automated_scan',targetAccountId:OWNER,contentType:'post',contentId:POST,...more};
  if(mediaId!==undefined)base.mediaId=mediaId;
  return base;
}

// Keep these assertions anchored to the *real* service implementation.
test('supplied correct Post media is checked against locked Post before incident insert',async()=>{
  const s=mock(); const r=await create(s.pool,args(MEDIA));
  assert.equal(r.id,INCIDENT);
  assert.equal(s.queries('SELECT media_id FROM public.posts').length,1);
  assert.deepEqual([...s.queries('SELECT media_id FROM public.posts')[0].params],[POST,OWNER]);
  assert.equal(s.queries('INSERT INTO public.basubasa_media_cleanup_holds').length,1);
  assert.ok(s.calls.findIndex(c=>c.q.includes('SELECT media_id FROM public.posts')) < s.calls.findIndex(c=>c.q.includes('INSERT INTO public.basubasa_child_safety_reports')));
  assert.ok(s.queries('COMMIT').length===1);
});
test('uppercase caller media UUID matches canonical Post UUID',async()=>{
  const s=mock(); await create(s.pool,args(MEDIA.toUpperCase()));
  const inserted=s.queries('INSERT INTO public.basubasa_child_safety_reports')[0];
  assert.equal(inserted.params.at(-1),MEDIA);
});
test('omitted media is resolved from owned locked Post',async()=>{
  const s=mock(); await create(s.pool,args(undefined));
  assert.equal(s.queries('SELECT media_id FROM public.posts').length,1);
  assert.equal(s.queries('INSERT INTO public.basubasa_media_cleanup_holds').length,1);
});
test('forged unrelated attached media is rejected before incident/account writes',async()=>{
  const s=mock(); await assert.rejects(create(s.pool,args(OTHER)), /does not belong/);
  assert.equal(s.queries('SELECT media_id FROM public.posts').length,1);
  assert.equal(s.queries('INSERT INTO public.basubasa_child_safety_reports').length,0);
  assert.equal(s.queries('UPDATE public.accounts').length,0);
  assert.equal(s.queries('INSERT INTO public.basubasa_media_cleanup_holds').length,0);
  assert.equal(s.queries('ROLLBACK').length,1);
  assert.equal(s.queries('COMMIT').length,0);
  assert.equal(s.counts().releaseCount,1);
});
test('caller media for text-only Post is rejected rather than held',async()=>{
  const s=mock({attached:null});
  await assert.rejects(create(s.pool,args(MEDIA)), /does not belong/);
  assert.equal(s.queries('INSERT INTO public.basubasa_child_safety_reports').length,0);
  assert.equal(s.queries('ROLLBACK').length,1);
});
test('text-only Post can be reported without asserting physical media preservation',async()=>{
  const s=mock({attached:null});
  await create(s.pool,args(undefined));
  assert.equal(s.queries('INSERT INTO public.basubasa_child_safety_reports')[0].params.at(-1),null);
  assert.equal(s.queries('INSERT INTO public.basubasa_media_cleanup_holds').length,0);
  assert.equal(s.queries('COMMIT').length,1);
});
test('wrong-account or deleted Post lookup never creates incident',async()=>{
  const s=mock({postMissing:true});
  await assert.rejects(create(s.pool,args(MEDIA)), /Post unavailable/);
  assert.equal(s.queries('INSERT INTO public.basubasa_child_safety_reports').length,0);
  assert.equal(s.queries('ROLLBACK').length,1);
});
test('malformed attachment returned from DB never becomes evidence',async()=>{
  const s=mock({attached:'not-a-uuid'});
  await assert.rejects(create(s.pool,args(undefined)), /invalid attachment identity/);
  assert.equal(s.queries('INSERT INTO public.basubasa_child_safety_reports').length,0);
  assert.equal(s.queries('ROLLBACK').length,1);
});
test('hold SQL failure still fails closed and rolls back',async()=>{
  const s=mock({holdFails:true});
  await assert.rejects(create(s.pool,args(MEDIA)), /synthetic hold unavailable/);
  assert.equal(s.queries('ROLLBACK').length,1);
  assert.equal(s.queries('COMMIT').length,0);
});
test('invalid supplied media UUID rejected without opening database connection',async()=>{
  const s=mock(); await assert.rejects(create(s.pool,args('bad')), /Invalid child safety report media ID/);
  assert.equal(s.counts().connectCount,0);
});
test('media-required non-Post incident without media rejects before transaction',async()=>{
  const s=mock(); await assert.rejects(create(s.pool,args(undefined,{contentType:'reel'})), /Media ID required/);
  assert.equal(s.counts().connectCount,0);
});
