'use strict';
// Offline tests for childSafetyService.js — pure logic and input validation.
// No database or network. Mock pool objects are used where DB calls are tested.
const test = require('node:test');
const assert = require('node:assert/strict');
const childSafety = require('../backend/services/childSafetyService');

test('childSafetyService: exports expected API', () => {
  assert.equal(typeof childSafety.isMinor, 'function');
  assert.equal(typeof childSafety.setDateOfBirth, 'function');
  assert.equal(typeof childSafety.applyMinorRestrictions, 'function');
  assert.equal(typeof childSafety.createChildSafetyReport, 'function');
  assert.equal(typeof childSafety.checkAgeGatedAccess, 'function');
  assert.equal(childSafety.MIN_AGE, 13);
  assert.equal(childSafety.ADULT_AGE, 18);
  assert.ok(Object.isFrozen(childSafety));
});

// SEC-05: these seven legacy age cases are replaced to cover the verified-age contract.
// SEC-09 incident-report tests below this section remain unchanged.
const sec05LegacyAge = require('../backend/services/childSafetyService');
const sec05LegacyAssert = require('node:assert/strict');
const sec05LegacyTest = require('node:test');

sec05LegacyTest('SEC-05: unknown age cannot access restricted content, but neutral access is unaffected', () => {
  const unknown = {known: false, minor: null, verified: false, age: null};
  sec05LegacyAssert.equal(sec05LegacyAge.checkAgeGatedAccess(unknown, 18), false);
  sec05LegacyAssert.equal(sec05LegacyAge.checkAgeGatedAccess(unknown, 0), true);
});

test('childSafetyService: checkAgeGatedAccess blocks minor from adult content', () => {
  assert.equal(childSafety.checkAgeGatedAccess({known: true, minor: true}, 18), false);
});

sec05LegacyTest('SEC-05: verified adult can access configured adult content', () => {
  const adult = {known: true, minor: false, verified: true, age: 18};
  sec05LegacyAssert.equal(sec05LegacyAge.checkAgeGatedAccess(adult, 18), true);
  sec05LegacyAssert.equal(sec05LegacyAge.checkAgeGatedAccess(adult, 21), false);
});

sec05LegacyTest('SEC-05: minor retains neutral feature access without adult privilege', () => {
  const minor = {known: true, minor: true, verified: false, age: 16};
  sec05LegacyAssert.equal(sec05LegacyAge.checkAgeGatedAccess(minor, 0), true);
  sec05LegacyAssert.equal(sec05LegacyAge.checkAgeGatedAccess(minor, 18), false);
});

sec05LegacyTest('SEC-05: declared adult without attestation is denied restricted content', () => {
  const selfDeclared = {known: true, minor: false, verified: false, age: 30};
  sec05LegacyAssert.equal(sec05LegacyAge.checkAgeGatedAccess(selfDeclared, 18), false);
  sec05LegacyAssert.equal(sec05LegacyAge.checkAgeGatedAccess(30, 18), false);
});

sec05LegacyTest('SEC-05: sticky minor flag prevents privilege escalation', () => {
  const previouslyMinor = {known: true, minor: true, verified: true, age: 30};
  sec05LegacyAssert.equal(sec05LegacyAge.checkAgeGatedAccess(previouslyMinor, 18), false);
});

sec05LegacyTest('SEC-05: legacy DOB setter does not accept invalid account input', async () => {
  const pool = {connect: () => { throw new Error('Legacy setter unexpectedly connected'); }};
  const result = await sec05LegacyAge.setDateOfBirth(pool, 'not-a-uuid', '2000-01-01');
  sec05LegacyAssert.equal(result, 'Use the session-bound age declaration endpoint');
});

sec05LegacyTest('SEC-05: legacy DOB setter cannot bypass session even with plausible adult DOB', async () => {
  const pool = {connect: () => { throw new Error('Legacy setter unexpectedly connected'); }};
  const result = await sec05LegacyAge.setDateOfBirth(pool, '12345678-1234-1234-8234-123456789abc', '2000-01-01');
  sec05LegacyAssert.equal(result, 'Use the session-bound age declaration endpoint');
});

test('childSafetyService: isMinor returns unknown when no DOB', async () => {
  const mockPool = {
    query: async () => ({rowCount: 1, rows: [{date_of_birth: null, is_minor: null, age_verified_at: null}]})
  };
  const result = await childSafety.isMinor(mockPool, '12345678-1234-1234-8234-123456789abc');
  assert.equal(result.known, false);
});

test('childSafetyService: isMinor returns minor status from DB', async () => {
  const mockPool = {
    query: async () => ({rowCount: 1, rows: [{date_of_birth: '2012-01-01', is_minor: true, age_verified_at: null}]})
  };
  const result = await childSafety.isMinor(mockPool, '12345678-1234-1234-8234-123456789abc');
  assert.equal(result.known, true);
  assert.equal(result.minor, true);
});

test('childSafetyService: createChildSafetyReport rejects invalid params', async () => {
  const mockPool = {connect: async () => ({query: async () => ({}), release: () => {}})};
  await assert.rejects(() =>
    childSafety.createChildSafetyReport(mockPool, {
      detectedBy: 'user_report',
      targetAccountId: 'bad-id',
      contentType: 'post',
      contentId: '12345678-1234-1234-8234-123456789abc'
    }),
    /Invalid child safety report/
  );
});

test('childSafetyService: createChildSafetyReport rejects invalid detection method', async () => {
  const mockPool = {connect: async () => ({query: async () => ({}), release: () => {}})};
  await assert.rejects(() =>
    childSafety.createChildSafetyReport(mockPool, {
      detectedBy: 'magic',
      targetAccountId: '12345678-1234-1234-8234-123456789abc',
      contentType: 'post',
      contentId: '12345678-1234-1234-8234-123456789abc'
    }),
    /Invalid detection method/
  );
});

// SEC-09 transaction model: these are offline protocol tests, not DB enforcement proof.
const ACCOUNT='12345678-1234-1234-8234-123456789abc';
const MEDIA='abcd1234-abcd-1234-8234-123456789abc';
const INPUT={detectedBy:'automated_scan',targetAccountId:ACCOUNT,contentType:'post',contentId:ACCOUNT,mediaId:MEDIA};
function fixture(options={}){
  if(!('postMedia' in options)) options.postMedia = MEDIA;
  const calls=[], releases=[];
  let tx=false, pending;
  let durable={reports:0,restricted:false,holds:{...options.holds}};
  const client={
    async query(sql,params){
      const op=sql==='BEGIN'||sql==='COMMIT'||sql==='ROLLBACK'?sql:
        sql.startsWith('SET LOCAL')?'SET':sql.startsWith('SELECT media_id')?'POST':
        sql.startsWith('INSERT INTO public.basubasa_child_safety_reports')?'REPORT':
        sql.startsWith('UPDATE public.accounts')?'ACCOUNT':'HOLD';
      calls.push(op);
      if(options.fail===op)throw options.error;
      if(op==='BEGIN'){assert.equal(tx,false);tx=true;pending=structuredClone(durable);return {};}
      assert.equal(tx,true,'queries must execute within transaction');
      if(op==='ROLLBACK'){
        if(options.rollbackError)throw options.rollbackError;
        tx=false;return {};
      }
      if(op==='COMMIT'){durable=pending;tx=false;if(options.lostCommitAck)throw options.lostCommitAck;return {};}
      if(op==='POST')return {rowCount:options.missingPost?0:1,rows:[{media_id:options.postMedia??null}]};
      if(op==='REPORT'){pending.reports++;return {rowCount:1,rows:options.badReport?[]:[{id:'report-123'}]};}
      if(op==='ACCOUNT'){pending.restricted=true;return {rowCount:1};}
      if(op==='HOLD'){
        assert.match(sql,/ON CONFLICT \(media_id,reason\) DO UPDATE SET expires_at=NULL/);
        assert.equal(params[0],MEDIA);
        pending.holds.child_safety_investigation=null;
        return options.badHold||{rowCount:1,rows:[{media_id:MEDIA,reason:'child_safety_investigation',expires_at:null}]};
      }
      return {};
    },
    release(error){releases.push(error);if(options.releaseError)throw options.releaseError;}
  };
  return {calls,releases,get durable(){return durable;},pool:{connect:async()=>client}};
}
async function report(f,input=INPUT){return childSafety.createChildSafetyReport(f.pool,input);}
test('SEC-09: successful report commits once, releases once, makes no physical preservation claim',async()=>{
  const f=fixture();assert.deepEqual(await report(f),{id:'report-123',status:'urgent'});
  assert.deepEqual(f.calls,['BEGIN','SET','POST','REPORT','ACCOUNT','HOLD','COMMIT']);
  assert.deepEqual(f.releases,[undefined]);assert.equal(f.durable.reports,1);
  assert.equal(f.durable.restricted,true);assert.equal(f.durable.holds.child_safety_investigation,null);
});
for(const code of ['23514','42501','42P01','23503','40P01'])test(`SEC-09: hold ${code} preserves original error and rolls back report/account`,async()=>{
  const error=Object.assign(new Error('fixture failure'),{code});
  const f=fixture({fail:'HOLD',error});await assert.rejects(report(f),e=>e===error);
  assert.deepEqual(f.calls,['BEGIN','SET','POST','REPORT','ACCOUNT','HOLD','ROLLBACK']);
  assert.deepEqual(f.durable,{reports:0,restricted:false,holds:{}});assert.deepEqual(f.releases,[undefined]);
});
for(const op of ['BEGIN','SET','REPORT','ACCOUNT','COMMIT'])test(`SEC-09: ${op} failure follows exact recovery protocol`,async()=>{
  const error=Object.assign(new Error(op),{code:'ECONNRESET'});
  const f=fixture({fail:op,error});await assert.rejects(report(f),e=>e===error);
  const sequence=['BEGIN','SET','POST','REPORT','ACCOUNT','HOLD','COMMIT'];
  assert.deepEqual(f.calls,[...sequence.slice(0,sequence.indexOf(op)+1),...(['BEGIN','COMMIT'].includes(op)?[]:['ROLLBACK'])]);
  assert.deepEqual(f.releases,[['BEGIN','COMMIT'].includes(op)?error:undefined]);assert.equal(f.durable.reports,0);
});
test('SEC-09: rollback failure discards connection but preserves primary error',async()=>{
  const error=new Error('original'), rollbackError=new Error('rollback');
  const f=fixture({fail:'HOLD',error,rollbackError});await assert.rejects(report(f),e=>e===error);
  assert.equal(f.calls.filter(x=>x==='ROLLBACK').length,1);assert.deepEqual(f.releases,[rollbackError]);
});
test('SEC-09: connect failure has no client to release or retry',async()=>{
  const error=new Error('connect');let attempts=0;
  await assert.rejects(childSafety.createChildSafetyReport({connect:async()=>{attempts++;throw error;}},INPUT),e=>e===error);
  assert.equal(attempts,1);
});
test('SEC-09: malformed report result fails before COMMIT',async()=>{
  const f=fixture({badReport:true});await assert.rejects(report(f));
  assert.equal(f.calls.includes('COMMIT'),false);assert.equal(f.calls.at(-1),'ROLLBACK');assert.equal(f.releases.length,1);
});
for(const value of ['',false,0,{},'not-a-uuid'])test(`SEC-09: supplied invalid media ${JSON.stringify(value)} never acquires client`,async()=>{
  const f=fixture();await assert.rejects(report(f,{...INPUT,mediaId:value}),/media ID/);assert.deepEqual(f.calls,[]);assert.deepEqual(f.releases,[]);
});
for(const contentType of ['story','reel','avatar','video','image','highlight','unknown'])test(`SEC-09: omitted ${contentType} media fails closed`,async()=>{
  const f=fixture();await assert.rejects(report(f,{...INPUT,contentType,mediaId:null}),/Media ID required/);assert.deepEqual(f.calls,[]);
});
for(const contentType of ['account','comment','text'])test(`SEC-09: ${contentType} incident can commit without media`,async()=>{
  const f=fixture();await report(f,{...INPUT,contentType,mediaId:null});assert.equal(f.calls.includes('HOLD'),false);assert.equal(f.durable.reports,1);
});
test('SEC-09: omitted Post media is resolved under row lock and held',async()=>{
  const f=fixture({postMedia:MEDIA});await report(f,{...INPUT,mediaId:undefined});assert.equal(f.durable.holds.child_safety_investigation,null);assert.equal(f.calls[2],'POST');
});
test('SEC-09: database-confirmed text Post needs no media hold',async()=>{
  const f=fixture({postMedia:null});await report(f,{...INPUT,mediaId:null});assert.equal(f.calls.includes('HOLD'),false);assert.equal(f.durable.reports,1);
});
test('SEC-09: missing Post cannot bypass hold by omission',async()=>{
  const f=fixture({missingPost:true});await assert.rejects(report(f,{...INPUT,mediaId:null}),/Post unavailable/);assert.equal(f.durable.reports,0);assert.equal(f.calls.at(-1),'ROLLBACK');
});
test('SEC-09: uppercase media UUID is normalized',async()=>{await report(fixture(),{...INPUT,mediaId:MEDIA.toUpperCase()});});
for(const prior of [undefined,null,'2000-01-01','2999-01-01'])test(`SEC-09: hold ${prior} becomes durable without changing independent reasons`,async()=>{
  const holds={basubasa_story_report:null,legal:'2999-01-01',copyright:null};
  if(prior!==undefined)holds.child_safety_investigation=prior;
  const f=fixture({holds});await report(f);await report(f);
  assert.deepEqual(f.durable.holds,{...holds,child_safety_investigation:null});assert.equal(f.durable.reports,2);
});
for(const badHold of [{rowCount:0,rows:[]},{rowCount:1,rows:[{media_id:MEDIA,reason:'legal',expires_at:null}]},{rowCount:1,rows:[{media_id:MEDIA,reason:'child_safety_investigation',expires_at:'2999-01-01'}]}])test('SEC-09: unverified durable hold result cannot commit',async()=>{
  const f=fixture({badHold});await assert.rejects(report(f),/DB hold not established/);assert.equal(f.durable.reports,0);assert.equal(f.calls.at(-1),'ROLLBACK');
});
test('SEC-09: lost COMMIT acknowledgement may already be durable; discard, no rollback/retry',async()=>{
 const error=new Error('lost commit acknowledgement');const f=fixture({lostCommitAck:error});
 await assert.rejects(report(f),e=>e===error);
 assert.equal(f.durable.reports,1);assert.equal(f.calls.filter(x=>x==='COMMIT').length,1);
 assert.equal(f.calls.includes('ROLLBACK'),false);assert.deepEqual(f.releases,[error]);
});
test('SEC-09: release error cannot replace original SQL error',async()=>{
 const error=Object.assign(new Error('hold'),{code:'23514'});
 const f=fixture({fail:'HOLD',error,releaseError:new Error('release')});
 await assert.rejects(report(f),e=>e===error);assert.equal(f.releases.length,1);
});
test('SEC-09: release failure after successful COMMIT never rolls back',async()=>{
 const error=new Error('release');const f=fixture({releaseError:error});
 await assert.rejects(report(f),e=>e===error);assert.equal(f.durable.reports,1);
 assert.equal(f.calls.includes('ROLLBACK'),false);assert.equal(f.releases.length,1);
});
