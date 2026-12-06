'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const {submitMetadataOnlyNotice} = require('../review_proposals/rightsMetadataOnlyIntake_REVIEW_ONLY.cjs');
const claimantId='13c615eb-eae8-4256-ae39-baaae5838412';
const targetId='a1571838-2361-46cf-995c-cb83e8178d75';
const mediaId='222a8f35-e912-4b74-8613-e097a0ba81d1';
const receiptId='88e6350e-3034-4e20-9420-f5dfb44141d1';
const payload = Object.freeze({targetType:'post', targetId, legalName:'Copyright Applicant',
  workDescription:'Original copyrighted photographic work',
  rightsExplanation:'The work appears without permission, and I have rights to object to this use.',
  evidenceUrl:'https://example.org/rights/info',signature:'Copyright Applicant',goodFaith:true,accuracy:true});
function fixture(opts={}) {
 const queries=[]; let released; let connectCount=0;
 const mediaRow={id:mediaId,deleted_at:opts.mediaDeleted?'2026-10-17T01:00:00Z':null};
 const targetRow={account_id:opts.self?claimantId:'3f179191-f0eb-48c6-bec9-b383d01733b7',
    deleted_at:opts.targetDeleted?'2026-10-17T01:00:00Z':null,media_id:opts.targetNoMedia?null:mediaId};
 const client={
   async query(sql,params) {
    queries.push({sql,params});
    if (sql==='COMMIT' && opts.lostCommit) {const e=new Error('commit-ack-lost');e.code='ECONNRESET';throw e;}
    if (['BEGIN','COMMIT','ROLLBACK'].includes(sql)||sql.startsWith('SET LOCAL')||sql.startsWith('SELECT pg_advisory_xact_lock')) return {rowCount:0,rows:[]};
    if (sql.includes('to_regclass('))return {rowCount:1,rows:[{installed:opts.noMetadataTable?false:true}]};
    if (sql.includes('AS daily_count'))return {rowCount:1,rows:[{daily_count:opts.quota ?? 0,duplicate:!!opts.duplicate}]};
    if (sql.includes('SELECT email FROM public.accounts'))return {rowCount:1,rows:[{email:'claimant@example.org'}]};
    if (sql.includes('SELECT account_id,deleted_at,media_id FROM public.posts'))return {rowCount:opts.noTarget?0:1,rows:opts.noTarget?[]:[targetRow]};
    if (sql.includes('FROM public.media_assets'))return {rowCount:opts.mediaMissing?0:1,rows:opts.mediaMissing?[]:[mediaRow]};
    if (sql.includes('SELECT media_id,state FROM public.basubasa_media_deletion_seals_v1'))return {rowCount:opts.sealState?1:0,rows:opts.sealState?[{media_id:mediaId,state:opts.sealState}]:[]};
    if (sql.includes('FROM public.basubasa_media_cleanup_queue'))return {rowCount:opts.cleanupAdvanced?1:0,rows:opts.cleanupAdvanced?[{media_id:mediaId}]:[]};
    if (sql.includes('INSERT INTO public.basubasa_rights_metadata_notices_v1')){
      return {rowCount:1,rows:[{id:receiptId,created_at:'2026-10-17T01:00:00Z'}]};
    }
    throw Error('Unexpected query '+sql);
   },
   release(err) {released=err||null;}
 };
 return {queries, client, pool:{async connect(){connectCount++;return client;}},get released(){return released;},get connectCount(){return connectCount;}};
}
const matches=f=>f.queries.map(q=>q.sql).join('\n');
const writes=f=>f.queries.filter(q=>/^\s*(INSERT|UPDATE|DELETE)\b/i.test(q.sql)).map(q=>q.sql).join('\n');
test('missing target yields a metadata-only receipt without claiming evidence preservation',async()=>{
 const f=fixture({noTarget:true});const out=await submitMetadataOnlyNotice(f.pool,claimantId,payload);
 assert.equal(out.http,202);assert.equal(out.caseId,receiptId);assert.equal(out.mediaPreserved,false);
 assert.equal(out.storagePresence,'not_verified');assert.match(writes(f),/INSERT INTO public\.basubasa_rights_metadata_notices_v1/);
 assert.doesNotMatch(writes(f),/UPDATE|DELETE|media_assets/);assert.equal(f.released,null);
 assert.ok(f.queries.some(q=>q.sql==='COMMIT'));
});
test('existing live retainable media uses the normal rights-evidence path, not fallback',async()=>{
 const f=fixture();const out=await submitMetadataOnlyNotice(f.pool,claimantId,payload);
 assert.deepEqual({http:out.http,rollback:out.rollback},{http:409,rollback:true});
 assert.doesNotMatch(writes(f),/INSERT/); assert.ok(f.queries.some(q=>q.sql==='ROLLBACK'));
 assert.match(matches(f),/FOR SHARE/);
});
test('sealed or quarantined intact media use the normal evidence/quarantine path',async()=>{
 for(const state of ['sealed','quarantined']){
  const f=fixture({sealState:state});const result=await submitMetadataOnlyNotice(f.pool,claimantId,payload);
  assert.equal(result.http,409);assert.doesNotMatch(writes(f),/INSERT/);
 }
});
test('deleting, uncertain or deleted media can create a metadata-only receipt',async()=>{
 for(const state of ['deleting','uncertain','deleted']){
  const f=fixture({sealState:state});const out=await submitMetadataOnlyNotice(f.pool,claimantId,payload);
  assert.equal(out.http,202);assert.equal(out.mediaPreserved,false);
  assert.match(writes(f),/INSERT INTO public\.basubasa_rights_metadata_notices_v1/);
  assert.doesNotMatch(writes(f),/basubasa_media_deletion_seals_v1/);
 }
});
test('soft-deleted or missing media and tombstoned cleanup allow metadata receipt',async()=>{
 for(const opts of [{mediaDeleted:true},{mediaMissing:true},{cleanupAdvanced:true}, {targetDeleted:true},{targetNoMedia:true}]){
  const f=fixture(opts); const out=await submitMetadataOnlyNotice(f.pool,claimantId,payload);
  assert.equal(out.http,202);assert.equal(out.mediaPreserved,false);
 }
});
test('own-content submission is refused and leaves no metadata record',async()=>{
 const f=fixture({self:true});const out=await submitMetadataOnlyNotice(f.pool,claimantId,payload);
 assert.equal(out.http,403);assert.doesNotMatch(writes(f),/INSERT/);
});
test('shared copyright notice gate refuses metadata-only intake without its draft table',async()=>{
 const f=fixture({noMetadataTable:true,noTarget:true});
 const out=await submitMetadataOnlyNotice(f.pool,claimantId,payload);
 assert.equal(out.http,503); assert.ok(f.queries.some(q=>q.sql==='ROLLBACK'));
 assert.doesNotMatch(writes(f),/INSERT/);
});
test('both normal and metadata-only daily complaints share the quota',async()=>{
 const f=fixture({quota:5});const out=await submitMetadataOnlyNotice(f.pool,claimantId,payload);
 assert.equal(out.http,429);assert.match(matches(f),/basubasa_copyright_cases/);
 assert.match(matches(f),/basubasa_rights_metadata_notices_v1/);
 assert.doesNotMatch(writes(f),/INSERT/);
});
test('same-target duplicate complaint rate-limited under account advisory lock',async()=>{
 const f=fixture({duplicate:true});const out=await submitMetadataOnlyNotice(f.pool,claimantId,payload);
 assert.equal(out.http,409);assert.match(matches(f),/pg_advisory_xact_lock/);
 assert.doesNotMatch(writes(f),/INSERT/);
});
test('invalid declarations or untrusted account id cannot create records',async()=>{
 const f=fixture();const bad=await submitMetadataOnlyNotice(f.pool,claimantId,{...payload,goodFaith:false});
 assert.equal(bad.http,400);assert.equal(f.connectCount,0);
 await assert.rejects(submitMetadataOnlyNotice(f.pool,'anonymous',payload),TypeError);
 assert.equal(f.connectCount,0);
});
test('uncertain PostgreSQL COMMIT discards the pool connection',async()=>{
 const f=fixture({noTarget:true,lostCommit:true});
 await assert.rejects(submitMetadataOnlyNotice(f.pool,claimantId,payload),/commit-ack-lost/);
 assert.ok(f.released instanceof Error);
});
test('metadata-only SQL does not FK media or claim it is preserved',()=>{
 const sql=fs.readFileSync(path.join(root,'review_proposals/20261017_metadata_only_rights_intake_REVIEW_ONLY.sql'),'utf8');
 assert.match(sql,/media_preserved boolean NOT NULL DEFAULT false CHECK \(media_preserved = false\)/);
 assert.match(sql,/storage_presence varchar\(16\) NOT NULL DEFAULT 'not_verified'/);
 assert.doesNotMatch(sql,/REFERENCES public\.media_assets/);
 assert.doesNotMatch(sql,/^\s*GRANT\s+/im);
 assert.match(sql,/BEFORE UPDATE OR DELETE ON public\.basubasa_rights_metadata_notices_v1/);
});
test('draft service is deliberately not mounted to a route and cannot activate storage deletion',()=>{
 const source=fs.readFileSync(path.join(root,'review_proposals/rightsMetadataOnlyIntake_REVIEW_ONLY.cjs'),'utf8');
 const remover=fs.readFileSync(path.join(root,'backend/services/mediaCleanupObjectRemover.js'),'utf8');
 assert.doesNotMatch(source,/deleteObject|unlink\(|reclaimMedia/);
 assert.doesNotMatch(source,/router\.|app\.use\(/);
 assert.match(remover,/MEDIA_LEASE_PROTOCOL_UNACCEPTED/);
});
