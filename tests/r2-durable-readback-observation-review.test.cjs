'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const {Readable}=require('node:stream');
const {recordReadbackObservation:record}=require('../review_proposals/r2DurableReadbackObservation_REVIEW_ONLY.cjs');
const ROOT=path.join(__dirname,'..');
const BYTES=Buffer.from('Synthetic journal readback: not actual Cloudflare R2');
const ATTEMPT='18f8226d-57f4-4b68-8e06-5ea607220591';
const OBSERVATION='80d23f4a-b6c7-4ef0-b927-99306d04ac63';
const ETAG='"saved-etag"';
const journal={attempt_id:ATTEMPT,bucket_kind:'images',object_key:'posts/images/pinned.webp',expected_bytes:String(BYTES.length),expected_sha256:crypto.createHash('sha256').update(BYTES).digest('hex'),content_type:'image/webp',observed_etag:ETAG,state:'verified'};
function environment({j=journal,head,body=BYTES,failInsert=false,insertResult,lateMutate}={}) {
  const calls=[];
  const db={async query(sql,args){
    calls.push({op:sql.startsWith('SELECT')?'select':'insert',sql,args});
    if(sql.startsWith('SELECT')) return j?{rowCount:1,rows:[{...j}]}:{rowCount:0,rows:[]};
    if(failInsert)throw Object.assign(new Error('no DB insert permission'),{code:'42501'});
    if(insertResult)return insertResult;
    return {rowCount:1,rows:[{observation_id:args[0],recorded_at:'2026-10-17T10:00:00Z'}]};
  }};
  const meta={ContentLength:BYTES.length,ETag:ETAG,ContentType:'image/webp'};
  const r2={async headObject(){calls.push({op:'HEAD'});return {...meta,...head};},
    async getObject({ifMatch}){calls.push({op:'GET',ifMatch});if(lateMutate)lateMutate();return {...meta,Body:Readable.from([body])};}};
  return {calls,db,r2};
}
async function attempt(env,extra={}){return record({db:env.db,r2:env.r2,attemptId:ATTEMPT,observationId:OBSERVATION,...extra});}
async function refuse(env,extra={}){await assert.rejects(attempt(env,extra));}
test('verified journal readback recorded only after HEAD/conditional GET/HEAD',async()=>{
  const e=environment();const out=await attempt(e);
  assert.deepEqual(e.calls.map(x=>x.op),['select','HEAD','GET','HEAD','insert']);
  assert.equal(e.calls[2].ifMatch,ETAG);
  assert.equal(e.calls[4].args[0],OBSERVATION);
  assert.equal(e.calls[4].args[1],ATTEMPT);
  assert.equal(e.calls[4].args[5],journal.expected_sha256);
  assert.equal(e.calls[4].args[6],ETAG);
  assert.equal(out.versionPinned,false);assert.equal(out.deletionAuthorized,false);assert.equal(out.publicationAuthorized,false);
});
test('attached journal accepts repeated readback observations without changing upload state',async()=>{
  const e=environment({j:{...journal,state:'attached'}});await attempt(e);
  assert.equal(e.calls.filter(x=>x.op==='insert').length,1);
  assert.ok(e.calls.every(x=>!x.sql || !/UPDATE|DELETE FROM/i.test(x.sql)));
});
test('reserved, possibly-written, reconcile-required and absent journals never contact R2',async()=>{
 for(const state of ['reserved','possibly_written','reconcile_required',null]){
  const e=environment({j:state?{...journal,state}:null});await refuse(e);assert.deepEqual(e.calls.map(x=>x.op),['select']);
 }
});
test('invalid attempt ID and observation ID refuse before any database or R2 call',async()=>{
 const e=environment();await refuse(e,{attemptId:'1'});await refuse(e,{observationId:'2'});
 assert.deepEqual(e.calls,[]);
});
test('incorrect journal SHA is refused after remote readback, never writes receipt',async()=>{
 const e=environment({j:{...journal,expected_sha256:'a'.repeat(64)}});await refuse(e);
 assert.ok(!e.calls.some(x=>x.op==='insert'));
});
test('journal with changed observed ETag cannot store a readback observation',async()=>{
 const e=environment({j:{...journal,observed_etag:'"old-etag"'}});await refuse(e);
 assert.ok(!e.calls.some(x=>x.op==='insert'));
});
test('remote HEAD mismatch is refused before GET and journal insertion',async()=>{
 const e=environment({head:{ContentLength:BYTES.length+1}});await refuse(e);
 assert.deepEqual(e.calls.map(x=>x.op),['select','HEAD']);
});
test('remote content replacement is refused before any DB insert',async()=>{
 const e=environment({body:Buffer.alloc(BYTES.length)});await refuse(e);
 assert.ok(!e.calls.some(x=>x.op==='insert'));
});
test('database insert failure is not reinterpreted as a verified receipt',async()=>{
 const e=environment({failInsert:true});await assert.rejects(attempt(e),x=>x.code==='42501');
 assert.equal(e.calls.filter(x=>x.op==='insert').length,1);
});
test('missing receipt result fails closed even after a correct R2 readback',async()=>{
 const e=environment({insertResult:{rowCount:0,rows:[]}});
 await assert.rejects(attempt(e),x=>x.code==='R2_READBACK_RECEIPT_UNAVAILABLE');
});
test('draft SQL ties receipts to upload attempts, guards identity and immutability',()=>{
 const sql=fs.readFileSync(path.join(ROOT,'review_proposals/20261017_r2_readback_observation_ledger_REVIEW_ONLY.sql'),'utf8');
 for(const x of ['REFERENCES public.basubasa_r2_upload_attempts_review_v1(attempt_id) ON DELETE RESTRICT',
   'FOR SHARE','NEW.observed_sha256 IS DISTINCT FROM j.expected_sha256','NEW.observed_etag IS DISTINCT FROM j.observed_etag',
   "TG_OP <> 'INSERT'",'NEW.recorded_at := clock_timestamp()','CHECK (deletion_authorized IS FALSE)',
   'CHECK (publication_authorized IS FALSE)','CHECK (version_pinned IS FALSE)']){
  assert.ok(sql.includes(x),x);
 }
 assert.doesNotMatch(sql.split('\n').filter(line=>!line.trimStart().startsWith('--')).join('\n'),/\bGRANT\s+|\bSECURITY DEFINER\b|\bDELETE FROM\b|\bUPDATE\s+public\.media_assets\b/i);
});
test('readback and receipt writers remain review-only and unmounted',()=>{
 const names=['backend/routes/media.js','backend/routes/reels.js','backend/routes/storyVideoUploads.js','backend/services/r2Storage.js','backend/services/mediaCleanupObjectRemover.js'];
 for(const name of names){const s=fs.readFileSync(path.join(ROOT,name),'utf8');
  assert.doesNotMatch(s,/r2DurableReadbackObservation_REVIEW_ONLY|basubasa_r2_readback_observations_review_v1/);
 }
 const s=fs.readFileSync(path.join(ROOT,'review_proposals/r2DurableReadbackObservation_REVIEW_ONLY.cjs'),'utf8');
 assert.doesNotMatch(s,/deleteObject\(|DeleteObjectCommand|putObject\(|PutObjectCommand|deletionAuthorized:\s*true|versionPinned:\s*true/);
});
