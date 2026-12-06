'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const rightsReviewTransaction = require('../backend/services/rightsReviewTransaction.js');
const sourcePath = path.resolve(__dirname, '../backend/routes/storyReports.js');
const STORY='11111111-1111-4111-8111-111111111111';
const MEDIA='22222222-2222-4222-8222-222222222222';
const OWNER='33333333-3333-4333-8333-333333333333';
const REPORTER='44444444-4444-4444-8444-444444444444';
const HIGHLIGHT='55555555-5555-4555-8555-555555555555';
const row = { account_id:OWNER, media_id:MEDIA, id:STORY };
function scenario(opts={}) {
  const calls=[];
  const lookups=[];
  const status={code:null, body:null};
  let releases=0;
  const client={
    async query(sql,params){
      calls.push({sql,params});
      if (/^\s*(BEGIN|SET LOCAL|COMMIT|ROLLBACK)\b/.test(sql))return {rowCount:0, rows:[]};
      if (/pg_advisory_xact_lock/.test(sql)) return {rowCount:1,rows:[{}]};
      if (/SELECT count\(\*\)::int AS n FROM public\.basubasa_story_reports/.test(sql)) return {rowCount:1,rows:[{n:opts.count??0}]};
      if (/INSERT INTO public\.basubasa_story_reports/.test(sql)) {
        if(opts.insertError)throw Object.assign(new Error('insertion failed'),{code:opts.insertError});
        return {rowCount:1,rows:[{id:'77777777-7777-4777-8777-777777777777',story_id_snapshot:STORY,highlight_id:opts.highlightId||null,status:'pending',created_at:'date'}]};
      }
      throw Error('Unexpected SQL: '+sql.slice(0,110));
    },
    release(err){releases++;if(err)calls.push({sql:'RELEASE_DISCARDED'});}
  };
  const pool={async connect(){calls.push({sql:'POOL_CONNECT'});return client;}};
  const routes={};
  const mkRouter=()=>({use(){},post(p,cb){routes[p]=cb;},get(){}});
  const vis=(kind,highlight,story,viewer,db)=>{
    assert.equal(story,STORY);
    assert.equal(viewer,REPORTER);
    if(kind==='highlight') assert.equal(highlight,HIGHLIGHT);
    if(db!==undefined) assert.equal(db,client,'in-transaction visibility must use locked transaction client');
    const transactional=db!==undefined;
    if(transactional && opts.txVisibilityError) throw Object.assign(new Error('visibility check failed'),{code:opts.txVisibilityError});
    lookups.push({kind,transactional});
    return Promise.resolve(transactional ? (opts.txTarget===undefined?row:opts.txTarget) : (opts.preflightTarget===undefined?row:opts.preflightTarget));
  };
  const m = {exports:{}};
  const deps = {
    'express':{Router:mkRouter},
    '../db':pool,
    '../middleware/auth':()=>{},
    '../middleware/requireModerator':()=>{},
    '../services/safeErrorLog':{logError(){}},
    '../services/storyAccess':{
      UUID:/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      visibleStory:(story,viewer,db)=>vis('story',null,story,viewer,db),
      visibleHighlightStory:(h,story,viewer,db)=>vis('highlight',h,story,viewer,db)
    },
    '../services/rightsReviewTransaction':rightsReviewTransaction,
    '../services/accountWriterTransaction':{authorize: async()=>async()=>{if(opts.revoked)throw Object.assign(new Error('revoked'),{code:'SOCIAL_AUTHORIZATION_DENIED'});}},
    '../services/moderationActorTransactionGuard':{assertModerationActorInTransaction:async()=>{}},
    '../services/storyReportEvidenceAdmission':{
      admitStoryReportEvidence:async(db,story)=>{
        assert.equal(db,client);assert.equal(story,STORY);
        calls.push({sql:'ADMISSION_CHECK'});
        return opts.admission===undefined ? {allowed:true,mediaId:MEDIA,ownerId:OWNER} : opts.admission;
      }
    }
  };
  vm.runInNewContext(fs.readFileSync(sourcePath,'utf8'),{
    module:m,exports:m.exports,
    require(id){if(Object.hasOwn(deps,id))return deps[id];throw new Error('Unexpected dependency '+id);},
    process:{env:{BASUBASA_STORIES_ENABLED:'1',BASUBASA_STORY_REPORTS_ENABLED:'1'}},
  },{filename:sourcePath,timeout:2000});
  const request = {
    body:{storyId:STORY, highlightId:opts.highlightId??null, reason:'abuse',details:'synthetic'},
    user:{id:REPORTER,accountType:'normal'}
  };
  const response = { status(code){status.code=code;return this;},json(body){status.body=body;return this;} };
  return {request,response,status,calls,lookups,routes, get releases(){return releases;},
    async run(){await routes['/'](request,response); return status;}
  };
}
function sqlCount(t,fragment){return t.calls.filter(x=>x.sql.includes(fragment)).length;}
function assertionsFailClosed(t){
  assert.equal(sqlCount(t,'INSERT INTO public.basubasa_story_reports'),0,'must not write report');
  assert.equal(sqlCount(t,'COMMIT'),0,'must never commit rejected report');
  assert.equal(sqlCount(t,'ROLLBACK'),1,'must rollback transaction');
  assert.equal(t.releases,1);
}
test('valid visible Story is checked preflight and inside transaction before INSERT',async()=>{
  const t=scenario(); const r=await t.run();
  assert.equal(r.code,201);
  assert.equal(sqlCount(t,'INSERT INTO public.basubasa_story_reports'),1);
  assert.equal(sqlCount(t,'COMMIT'),1);
  assert.equal(sqlCount(t,'ROLLBACK'),0);
  assert.deepEqual(t.lookups,[{kind:'story',transactional:false},{kind:'story',transactional:true}]);
  const visibilityLogIndex=t.calls.findIndex(x=>x.sql==='ADMISSION_CHECK');
  assert(visibilityLogIndex>0);
});
test('Highlight reporting also uses transactional visibility with same Highlight ID',async()=>{
  const t=scenario({highlightId:HIGHLIGHT});const r=await t.run();
  assert.equal(r.code,201);
  assert.deepEqual(t.lookups,[{kind:'highlight',transactional:false},{kind:'highlight',transactional:true}]);
});
for(const [name, txTarget] of [
  ['blocked or private Story no longer visible',null],
  ['Story owner replaced',{...row,account_id:REPORTER}],
  ['Story media replaced',{...row,media_id:OWNER}],
  ['Story owner different from locked owner',{...row,account_id:HIGHLIGHT}],
]){
  test(name+' prevents report insert and rolls back',async()=>{
    const t=scenario({txTarget}); const r=await t.run();
    assert.equal(r.code,404);assertionsFailClosed(t);
    assert.equal(t.lookups.length,2);
  });
}
test('Highlight removed between preflight and transaction is rejected',async()=>{
  const t=scenario({highlightId:HIGHLIGHT,txTarget:null});const r=await t.run();
  assert.equal(r.code,404);assertionsFailClosed(t);
});
test('preflight invisible Story cannot open transaction',async()=>{
  const t=scenario({preflightTarget:null});const r=await t.run();
  assert.equal(r.code,404);assert.equal(sqlCount(t,'POOL_CONNECT'),0);
  assert.equal(t.lookups.length,1);
});
test('advanced deletion admission remains 409 and cannot insert',async()=>{
  const t=scenario({admission:{allowed:false,reason:'MEDIA_CLEANUP_ALREADY_ADVANCED'}});const r=await t.run();
  assert.equal(r.code,409);assertionsFailClosed(t);
  assert.equal(t.lookups.length,1);
});
test('daily reporter cap still prevents admission and insert',async()=>{
  const t=scenario({count:25});const r=await t.run();
  assert.equal(r.code,429);assertionsFailClosed(t);
  assert.equal(t.lookups.length,1);
});
test('revoked reporter session prevents COMMIT even after insert',async()=>{
  const t=scenario({revoked:true});const r=await t.run();
  assert.equal(r.code,401);
  assert.equal(sqlCount(t,'INSERT INTO public.basubasa_story_reports'),1);
  assert.equal(sqlCount(t,'COMMIT'),0);
  assert.equal(sqlCount(t,'ROLLBACK'),1);
});
test('insertion SQL failure does not commit, returns temporary failure',async()=>{
  const t=scenario({insertError:'42501'});const r=await t.run();
  assert.equal(r.code,503);
  assert.equal(sqlCount(t,'COMMIT'),0);
  assert.equal(sqlCount(t,'ROLLBACK'),1);
});
test('transactional visibility failure fails closed without INSERT',async()=>{
  const t=scenario({txVisibilityError:'42501'});const r=await t.run();
  assert.equal(r.code,503);assertionsFailClosed(t);
});
