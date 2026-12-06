'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const transaction=require('../backend/services/rightsReviewTransaction.js');
const STORY='11111111-1111-4111-8111-111111111111';
const MEDIA='22222222-2222-4222-8222-222222222222';
const OWNER='33333333-3333-4333-8333-333333333333';
const MOD='44444444-4444-4444-8444-444444444444';
const REPORT='55555555-5555-4555-8555-555555555555';
function scenario(o={}){
 const calls=[],routes={},response={code:200,body:null};let releases=0,assertions=0;
 const client={async query(sql,params){
    calls.push({sql,params});
    if(/^\s*(BEGIN|SET LOCAL|COMMIT|ROLLBACK)\b/.test(sql))return {rowCount:0,rows:[]};
    if(/pg_advisory_xact_lock/.test(sql))return {rowCount:1,rows:[{}]};
    if(/SELECT id,media_id FROM public\.stories/.test(sql))return o.missingStory?{rowCount:0,rows:[]}: {rowCount:1,rows:[{id:STORY,media_id:MEDIA}]};
    if(/verified_media_id/.test(sql))return o.noMedia?{rowCount:0,rows:[]}: {rowCount:1,rows:[{
      id:STORY,media_id:MEDIA,account_id:o.owner||OWNER,verified_media_id:MEDIA,
      ...(o.malformedState?{}:{deleted_at:o.live?null:'2026-10-29T00:00:00Z'}),expired:!!o.expired||!o.live}]};
    if(/SELECT id FROM public\.basubasa_story_reports/.test(sql))return o.duplicate?{rowCount:1,rows:[{id:REPORT}]}:{rowCount:0,rows:[]};
    if(/SELECT id,status,preservation_unconfirmed/.test(sql))return o.noFinalReceipt?{rowCount:0,rows:[]}:
      {rowCount:1,rows:[{id:REPORT,status:'reviewing',preservation_unconfirmed:true}]};
    if(/INSERT INTO public\.basubasa_story_reports/.test(sql)){
      if(o.pgError)throw Object.assign(new Error('SQL failed'),{code:o.pgError});
      return {rowCount:1,rows:[{id:REPORT,status:o.badStatus?'pending':'reviewing',preservation_unconfirmed:o.badReceipt?null:!o.staleReturning}]};
    }
    if(/INSERT INTO public\.basubasa_story_report_events/.test(sql))return {rowCount:o.noAudit?0:1,rows:[]};
    throw Error('Unexpected SQL '+sql.slice(0,90));
 },release(err){releases++;if(err)calls.push({sql:'DISCARD'});}};
 const pool={async connect(){calls.push({sql:'CONNECT'});return client;}};
 const makeRouter=()=>({use(){},post(route,fn){routes[route]=fn;},get(){}});
 const deps={
   express:{Router:makeRouter},'../db':pool,'../middleware/auth':()=>{},
   '../middleware/requireModerator':()=>{},'../services/safeErrorLog':{logError(){}},
   '../services/storyAccess':{UUID:/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
     visibleStory:async()=>null,visibleHighlightStory:async()=>null},
   '../services/rightsReviewTransaction':transaction,
   '../services/accountWriterTransaction':{authorize:async()=>async()=>{}},
   '../services/moderationActorTransactionGuard':{assertModerationActorInTransaction:async()=>{
     assertions++;if(o.revoked&&assertions===2)throw Object.assign(Error('revoke'),{code:'SOCIAL_AUTHORIZATION_DENIED'});
   }},
   '../services/storyReportEvidenceAdmission':{admitStoryReportEvidence:async()=>({allowed:false})}
 };
 const module={exports:{}};
 const source=path.resolve(__dirname,'../backend/routes/storyReports.js');
 vm.runInNewContext(fs.readFileSync(source,'utf8'),{module,exports:module.exports,require(id){
    if(Object.hasOwn(deps,id))return deps[id];throw Error('No mock '+id);
 },process:{env:{BASUBASA_TRUSTED_LATE_STORY_INTAKE_ENABLED:o.enabled?'1':'0'}},
 },{filename:source,timeout:2500});
 const req={body:o.body||{storyId:STORY,reason:'illegal_content',details:'Verified internal incident'},
 user:{id:o.actorMismatch?OWNER:MOD},moderator:{accountId:MOD}};
 const res={status(code){response.code=code;return this;},json(body){response.body=body;return this;}};
 return {response,calls,req,res,get assertions(){return assertions;},get releases(){return releases;},
  async run(){assert.equal(typeof routes['/late-intake'],'function');await routes['/late-intake'](req,res);return response;}};
}
const count=(t,s)=>t.calls.filter(c=>c.sql.includes(s)).length;
function denied(t){assert.equal(count(t,'INSERT INTO public.basubasa_story_reports'),0);assert.equal(count(t,'COMMIT'),0);}
test('late intake disabled by default and does not open transaction',async()=>{const t=scenario();assert.equal((await t.run()).code,404);denied(t);assert.equal(count(t,'CONNECT'),0);});
test('trusted moderator can intake verifiable late Story, and record preservation state atomically',async()=>{const t=scenario({enabled:true});const r=await t.run();assert.equal(r.code,201);assert.equal(r.body.report.preservationUnconfirmed,true);assert.equal(count(t,'INSERT INTO public.basubasa_story_reports'),1);assert.equal(count(t,'INSERT INTO public.basubasa_story_report_events'),1);assert.equal(count(t,'COMMIT'),1);assert.equal(t.assertions,2);assert.equal(t.releases,1);});
test('untrusted request cannot submit a media or owner ID',async()=>{const t=scenario({enabled:true,body:{storyId:STORY,mediaId:MEDIA,reason:'illegal_content',details:'x'}});assert.equal((await t.run()).code,400);denied(t);});
test('unverified story identity is denied before insert',async()=>{const t=scenario({enabled:true,missingStory:true});assert.equal((await t.run()).code,404);denied(t);assert.equal(count(t,'ROLLBACK'),1);});
test('missing referenced media is denied before insert',async()=>{const t=scenario({enabled:true,noMedia:true});assert.equal((await t.run()).code,404);denied(t);});
test('cannot use late intake for an ordinary live Story',async()=>{const t=scenario({enabled:true,live:true});assert.equal((await t.run()).code,409);denied(t);});
test('moderator cannot review own Story',async()=>{const t=scenario({enabled:true,owner:MOD});assert.equal((await t.run()).code,403);denied(t);});
test('session/moderator actor mismatch prevents connection',async()=>{const t=scenario({enabled:true,actorMismatch:true});assert.equal((await t.run()).code,403);denied(t);assert.equal(count(t,'CONNECT'),0);});
test('existing active trusted report cannot be duplicated',async()=>{const t=scenario({enabled:true,duplicate:true});assert.equal((await t.run()).code,409);denied(t);});
test('SQL permission/trigger failure rejects and rolls back rather than claim retention',async()=>{const t=scenario({enabled:true,pgError:'42501'});assert.equal((await t.run()).code,503);assert.equal(count(t,'COMMIT'),0);assert.equal(count(t,'ROLLBACK'),1);});
test('missing trustworthy preservation status refuses COMMIT',async()=>{const t=scenario({enabled:true,badReceipt:true});assert.equal((await t.run()).code,503);assert.equal(count(t,'COMMIT'),0);assert.equal(count(t,'ROLLBACK'),1);});
test('moderator revoked on final check cannot commit incident',async()=>{const t=scenario({enabled:true,revoked:true});assert.equal((await t.run()).code,503);assert.equal(count(t,'COMMIT'),0);assert.equal(count(t,'ROLLBACK'),1);});
test('hard-deleted Story without canonical row is rejected regardless of purported incident type',async()=>{const t=scenario({enabled:true,missingStory:true,body:{storyId:STORY,reason:'illegal_content',details:'A claim requiring verification'}});assert.equal((await t.run()).code,404);denied(t);});
test('child-safety claims require separate urgent incident service, never misclassified as Story intake',async()=>{const t=scenario({enabled:true,body:{storyId:STORY,reason:'child_safety',details:'x'}});assert.equal((await t.run()).code,400);denied(t);});
test('missing canonical deletion state cannot be used to claim late access',async()=>{const t=scenario({enabled:true,malformedState:true});assert.equal((await t.run()).code,503);denied(t);});
test('unexpected report status is not treated as a trusted intake receipt',async()=>{const t=scenario({enabled:true,badStatus:true});assert.equal((await t.run()).code,503);assert.equal(count(t,'COMMIT'),0);});
test('AFTER INSERT uncertainty overrides the stale RETURNING value',async()=>{
 const t=scenario({enabled:true,staleReturning:true});const r=await t.run();
 assert.equal(r.code,201);assert.equal(r.body.report.preservationUnconfirmed,true);
 assert.equal(r.body.report.physicalPreservationVerified,false);
 assert.equal(count(t,'SELECT id,status,preservation_unconfirmed'),1);
});
test('missing final stored receipt rolls back instead of returning stale preservation',async()=>{
 const t=scenario({enabled:true,noFinalReceipt:true});assert.equal((await t.run()).code,503);
 assert.equal(count(t,'COMMIT'),0);assert.equal(count(t,'ROLLBACK'),1);
});
test('suppressed late-intake audit rolls back the report',async()=>{
 const t=scenario({enabled:true,noAudit:true});assert.equal((await t.run()).code,503);
 assert.equal(count(t,'COMMIT'),0);assert.equal(count(t,'ROLLBACK'),1);
});
