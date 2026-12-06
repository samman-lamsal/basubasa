'use strict';
// Review-only source-latched integration. No database, Cloudflare or production.
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const fsp=require('node:fs/promises');
const crypto=require('node:crypto');
const {createWorkerBoundImageJournal,isWorkerBoundImageJournal}=require('../review_proposals/r2ImageJournalRoleBoundary_REVIEW_ONLY.cjs');
const route=require('../backend/services/r2AttestedImageRouteReview.js');
const ID='44c97b82-e38a-49f6-b390-7aee052f62aa';
const OWNER='db376fb9-e72c-4317-8bef-ef4031830156';
const valid={effective_role:'basubasa_r2_image_worker',superuser:false,create_db:false,create_role:false,replication:false,bypass_rls:false};
function createBoundary(role=valid){
 let probed=0;
 const workerPool={async connect(){return {async query(sql){probed++;if(sql.includes('pg_catalog.pg_roles'))return {rowCount:1,rows:[role]};throw Error('No SQL authorized in this mock');},release(){}};}};
 const boundary=createWorkerBoundImageJournal({workerPool,webPool:{async connect(){throw Error('web used');}}});
 return {boundary,workerPool,getProbes:()=>probed};
}
async function fixture(fn){const folder=await fsp.mkdtemp(path.join(os.tmpdir(),'basa-boundary-'));
 const file=path.join(folder,'image.webp');const bytes=Buffer.from('deterministic review-only image bytes');
 await fsp.writeFile(file,bytes);try{return await fn({file,bytes});}finally{await fsp.rm(folder,{recursive:true,force:true});}}
function args(f){return {authenticatedAccountId:OWNER,authenticatedAccountType:'normal',authenticatedAuthVersion:3,authenticatedSessionId:'00000000-0000-4000-8000-000000000001',purpose:'post_image',mediaId:ID,filePath:f.file,objectKey:`posts/images/${ID}.webp`,sizeBytes:f.bytes.length,width:32,height:32,
 r2:{uploadBuffer(){throw Error('unexpected R2')},headObject(){throw Error('unexpected R2')},getObject(){throw Error('unexpected R2')}}};}
test('worker boundary is not forged by a plain object or object with identical keys',()=>{
 const {boundary}=createBoundary();assert.equal(isWorkerBoundImageJournal(boundary),true);
 assert.equal(isWorkerBoundImageJournal({...boundary}),false);
 assert.equal(isWorkerBoundImageJournal({pool:boundary.pool,journal:boundary.journal}),false);
 assert.equal(Object.isFrozen(boundary),true);assert.equal(Object.isFrozen(boundary.pool),true);
 assert.equal(Object.isFrozen(boundary.journal),true);
});
test('image adapter refuses a web pool and journal, before source read or remote writes',()=>fixture(async f=>{
 let calls=0;const a=args(f);a.pool={connect(){calls++}};a.journal={};
 await assert.rejects(route.reviewAttach({...a,coordinator(){calls++;}}),/Attested image dependencies missing/);
 assert.equal(calls,0);
}));
test('image adapter rejects spread-cloned boundary before accessing storage',()=>fixture(async f=>{
 let invoked=0;const {boundary}=createBoundary();
 await assert.rejects(route.reviewAttach({...args(f),workerBoundary:{...boundary},coordinator(){invoked++;}}),/Attested image dependencies missing/);
 assert.equal(invoked,0);
}));
test('auth and worker validation precede SHA hash and coordinator call',()=>fixture(async f=>{
 let called=0;const {boundary}=createBoundary();
 await assert.rejects(route.reviewAttach({...args(f),workerBoundary:boundary,authenticatedAccountType:'anonymous',purpose:'avatar',objectKey:`avatars/${ID}.webp`,coordinator(){called++}}),/Invalid attested image route request/);
 assert.equal(called,0);
}));
test('valid boundary passes same restricted pool and journal into image coordinator',()=>fixture(async f=>{
 let called=0;const {boundary}=createBoundary();
 const ret=await route.reviewAttach({...args(f),workerBoundary:boundary,coordinator:async supplied=>{
   called++;assert.equal(supplied.pool,boundary.pool);assert.equal(supplied.journal,boundary.journal);
   assert.equal(supplied.attempt.expectedSha256,crypto.createHash('sha256').update(f.bytes).digest('hex'));
   return {deliveryApproved:false,physicalDeletionAuthorized:false};}});
 assert.equal(called,1);assert.equal(ret.deliveryApproved,false);
}));
test('elevated role fails before worker journal SQL',async()=>{
 const {boundary,getProbes}=createBoundary({...valid,superuser:true});
 await assert.rejects(boundary.journal.reserve({}),{code:'R2_IMAGE_WORKER_ROLE_REQUIRED'});
 assert.equal(getProbes(),1);
});
test('failed role check on the attachment pool refuses before BEGIN and discards client',async()=>{
 const {boundary}=createBoundary({...valid,effective_role:'basubasa_web'});
 await assert.rejects(boundary.pool.connect(),{code:'R2_IMAGE_WORKER_ROLE_REQUIRED'});
});
test('real media route never passes ordinary web pool into disabled attested branch',()=>{
 const src=fs.readFileSync(path.join(__dirname,'../backend/routes/media.js'),'utf8');
 const blocks=src.match(/media = await assembly\.attachPrivate\(\{[\s\S]*?\}\)/g)||[];
 assert.equal(blocks.length,2);
 for(const b of blocks){assert.doesNotMatch(b,/\bpool\s*,|workerBoundary:/);assert.match(b,/principal:\s*\{\s*id:\s*req\.user\.id,\s*accountType:\s*req\.user\.accountType,\s*authVersion:\s*req\.user\.authVersion,\s*sessionId:\s*req\.user\.sessionId\s*\}/);}
 assert.match(fs.readFileSync(path.join(__dirname,'../backend/services/r2AttestedImageRouteReview.js'),'utf8'),/RELEASE_APPROVED_IN_SOURCE = false/);
});
test('no implicit credential bootstrap or migration registration in the bridge',()=>{
 const paths=['../backend/routes/media.js','../backend/services/r2AttestedImageRouteReview.js'];
 for(const p of paths){const src=fs.readFileSync(path.join(__dirname,p),'utf8');
  assert.doesNotMatch(src,/new\s+Pool\s*\(/);assert.doesNotMatch(src,/process\.env\.R2_ACCESS_KEY_ID/);}
 assert.equal(route.isEnabledFor({cloudFirst:true,accountId:OWNER,accountType:'normal'}),false);
});

test('missing and malformed session refused before image read or journal',()=>fixture(async f=>{
 const {boundary}=createBoundary();
 for(const id of [undefined,null,'invalid','00000000-0000-4000-0000-000000000001']){
  let started=0;
  await assert.rejects(route.reviewAttach({...args(f),workerBoundary:boundary,authenticatedSessionId:id,
   coordinator:async()=>{started++;}}),/Invalid attested image route request/);
  assert.equal(started,0);
 }
}));
test('image route forwards verified session ID to the disabled coordinator',()=>fixture(async f=>{
 const {boundary}=createBoundary();let called=0;
 await route.reviewAttach({...args(f),workerBoundary:boundary,coordinator:async data=>{
  called++;assert.equal(data.authenticatedSessionId,'00000000-0000-4000-8000-000000000001');
  return {deliveryApproved:false,physicalDeletionAuthorized:false};
 }});
 assert.equal(called,1);
}));
