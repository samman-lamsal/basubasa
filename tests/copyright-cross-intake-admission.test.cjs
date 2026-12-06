'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {checkCopyrightNoticeAdmission} = require('../backend/services/copyrightNoticeAdmission');
const account = '13c615eb-eae8-4256-ae39-baaae5838412';
const target = 'a1571838-2361-46cf-995c-cb83e8178d75';
function fixture({installed=true, count=0, duplicate=false, broken=null}={}) {
 const seen=[];
 const client={async query(sql,params){
  seen.push({sql,params});
  if(broken === 'query')throw Error('db unavailable');
  if(sql.startsWith('SELECT pg_advisory_xact_lock')) return {rowCount:1,rows:[{}]};
  if(sql.includes('to_regclass'))return broken==='schema'
     ? {rowCount:1,rows:[{installed:null}]}
     : {rowCount:1,rows:[{installed}]};
  if(sql.includes('AS daily_count'))return broken==='counter'
    ? {rowCount:1,rows:[{daily_count:'infinity',duplicate:false}]}
    : {rowCount:1,rows:[{daily_count:String(count),duplicate}]};
  throw Error('Unexpected query '+sql);
 }};
 return {client,seen};
}
const allSql = f => f.seen.map(v=>v.sql).join('\n');
test('both intake paths use one immutable transaction-scoped advisory lock',async()=>{
 const f=fixture();const out=await checkCopyrightNoticeAdmission(f.client,account,'post',target);
 assert.equal(out.allowed,true);
 assert.equal(f.seen.length,3);
 assert.match(f.seen[0].sql,/pg_advisory_xact_lock\(hashtextextended\(\$1::text,97414\)\)/);
 assert.deepEqual(f.seen[0].params,[account]);
 assert.deepEqual(f.seen[2].params,[account,'post',target]);
});
test('installed metadata table is counted with ordinary copyright cases',async()=>{
 const f=fixture({installed:true,count:4});
 assert.equal((await checkCopyrightNoticeAdmission(f.client,account,'reel',target)).allowed,true);
 const sql=allSql(f);
 assert.match(sql,/FROM public\.basubasa_copyright_cases/);
 assert.match(sql,/FROM public\.basubasa_rights_metadata_notices_v1/);
 assert.match(sql,/COUNT\(\*\)/);
 assert.match(sql,/created_at>statement_timestamp\(\)-interval '24 hours'/);
 assert.match(sql,/status IN \('pending','reviewing','removed'\)/);
});
test('limit is enforced before writing at exactly five notices',async()=>{
 const f=fixture({count:5});const out=await checkCopyrightNoticeAdmission(f.client,account,'post',target);
 assert.equal(out.allowed,false);assert.equal(out.http,429);
});
test('duplicate target across intake paths is refused',async()=>{
 const f=fixture({duplicate:true});const out=await checkCopyrightNoticeAdmission(f.client,account,'reel',target);
 assert.equal(out.allowed,false);assert.equal(out.http,409);
 assert.match(allSql(f),/OR EXISTS/);
});
test('daily limit takes priority when both conditions are true',async()=>{
 const f=fixture({count:5,duplicate:true});const out=await checkCopyrightNoticeAdmission(f.client,account,'post',target);
 assert.equal(out.http,429);
});
test('standard route retains legacy operation without draft table',async()=>{
 const f=fixture({installed:false});const out=await checkCopyrightNoticeAdmission(f.client,account,'post',target);
 assert.equal(out.allowed,true);assert.equal(out.metadataTableAvailable,false);
 assert.doesNotMatch(f.seen[2].sql,/basubasa_rights_metadata_notices_v1/);
 assert.match(f.seen[2].sql,/basubasa_copyright_cases/);
});
test('draft metadata route fails closed when table is absent',async()=>{
 const f=fixture({installed:false});const out=await checkCopyrightNoticeAdmission(f.client,account,'post',target,{requireMetadataTable:true});
 assert.equal(out.allowed,false);assert.equal(out.http,503);
 assert.equal(f.seen.length,2);
});
test('database errors are not converted into allow decisions',async()=>{
 const f=fixture({broken:'query'});
 await assert.rejects(checkCopyrightNoticeAdmission(f.client,account,'post',target),/db unavailable/);
});
test('missing or malformed schema introspection fails closed',async()=>{
 const f=fixture({broken:'schema'});
 await assert.rejects(checkCopyrightNoticeAdmission(f.client,account,'post',target),/Cannot verify/);
});
test('malformed quota query result fails closed',async()=>{
 const f=fixture({broken:'counter'});
 await assert.rejects(checkCopyrightNoticeAdmission(f.client,account,'post',target),/Cannot verify/);
});
test('untrusted targets or account ids are rejected before SQL',async()=>{
 const f=fixture();
 await assert.rejects(checkCopyrightNoticeAdmission(f.client,'anonymous','post',target),TypeError);
 await assert.rejects(checkCopyrightNoticeAdmission(f.client,account,'story',target),TypeError);
 await assert.rejects(checkCopyrightNoticeAdmission(f.client,account,'post','wrong'),TypeError);
 assert.equal(f.seen.length,0);
});
test('standard notice route and draft metadata intake both call the same gate inside tx',()=>{
 const standard=fs.readFileSync(path.resolve(__dirname,'../backend/routes/copyright.js'),'utf8');
 const draft=fs.readFileSync(path.resolve(__dirname,'../review_proposals/rightsMetadataOnlyIntake_REVIEW_ONLY.cjs'),'utf8');
 assert.match(standard,/checkCopyrightNoticeAdmission\(\s*client,req\.user\.id,notice\.targetType,notice\.targetId\)/);
 assert.match(draft,/checkCopyrightNoticeAdmission\(client, authenticatedAccountId/);
 assert.match(draft,/requireMetadataTable:true/);
 assert.doesNotMatch(standard,/COUNT\(\*\)::int AS n FROM public\.basubasa_copyright_cases/);
 assert.doesNotMatch(draft,/SELECT id FROM public\.basubasa_rights_metadata_notices_v1/);
 assert.match(standard,/const out=await tx\(async client=>/);
 assert.match(draft,/rightsTransaction\(pool, async client =>/);
});
test('no external copyright route, migration, or physical deletion is enabled',()=>{
 const draft=fs.readFileSync(path.resolve(__dirname,'../review_proposals/rightsMetadataOnlyIntake_REVIEW_ONLY.cjs'),'utf8');
 const server=fs.readFileSync(path.resolve(__dirname,'../backend/server.js'),'utf8');
 const fence=fs.readFileSync(path.resolve(__dirname,'../backend/services/mediaCleanupObjectRemover.js'),'utf8');
 assert.doesNotMatch(server,/rightsMetadataOnlyIntake_REVIEW_ONLY/);
 assert.doesNotMatch(draft,/express\(/);
 assert.match(fence,/MEDIA_LEASE_PROTOCOL_UNACCEPTED/);
});
