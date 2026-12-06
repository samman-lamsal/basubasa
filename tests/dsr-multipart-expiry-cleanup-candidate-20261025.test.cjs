'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const {sweepExpiredMultipartCandidate, WORKER_LOGIN} = require('../backend/services/dsrMultipartExpiryCleanupCandidate');
function fake({role=WORKER_LOGIN, count=3, failure, malformed, connectFailure=false}={}) {
  const log=[];let releaseValue='unreleased', connected=false;
  const client={
    async query(sql, args) {
      log.push({sql,args});
      if (failure?.at && sql.includes(failure.at)) throw failure.error || new Error('synthetic failure');
      if (sql.startsWith('SELECT current_user')) return {rowCount:1,rows:[{current_role:role,login_role:role}]};
      if (sql.includes('cleanup_count(')||sql.includes('cleanup_delete('))
        return malformed ? {rowCount:1,rows:[{n:malformed}]} : {rowCount:1,rows:[{n:count}]};
      return {rowCount:0,rows:[]};
    },
    release(reason) {releaseValue=reason || null;}
  };
  return { pool:{connect:async()=>{if(connectFailure)throw new Error('synthetic connection failure');connected=true;return client;}},
    log, release:()=>releaseValue,connected:()=>connected };
}
test('dry-run only calls bounded count gateway',async()=>{
 const f=fake({count:4});const r=await sweepExpiredMultipartCandidate(f.pool,{limit:7,execute:false});
 assert.deepEqual(r,{mode:'DRY_RUN',eligibleAtMost:4,deleted:0});
 assert.equal(f.log.filter(q=>q.sql.includes('cleanup_count(')).length,1);
 assert.equal(f.log.filter(q=>q.sql.includes('cleanup_delete(')).length,0);
 assert.equal(f.log.at(-1).sql,'COMMIT');assert.equal(f.release(),null);
});
test('execute calls private delete gateway only, never direct DELETE',async()=>{
 const f=fake({count:3});const r=await sweepExpiredMultipartCandidate(f.pool,{execute:true,limit:5});
 assert.deepEqual(r,{mode:'EXECUTE',eligibleAtMost:3,deleted:3});
 assert.equal(f.log.filter(q=>q.sql.includes('cleanup_delete(')).length,1);
 assert.equal(f.log.some(q=>/^\s*DELETE\s/i.test(q.sql)),false);
 assert.deepEqual(f.log.find(q=>q.sql.includes('cleanup_delete(')).args,[5]);
});
test('invalid limits and execute flags fail before connecting',async()=>{
 for (const opts of [{limit:0},{limit:101},{limit:1.2},{limit:NaN},{limit:Infinity},{execute:'true'},null]){
  const f=fake();await assert.rejects(sweepExpiredMultipartCandidate(f.pool,opts),/Invalid private/);
  assert.equal(f.connected(),false);
 }
});
test('web login and role impersonation cannot pass explicit connection guard',async()=>{
 const f=fake({role:'socialapp'});
 await assert.rejects(sweepExpiredMultipartCandidate(f.pool,{execute:true}),/Dedicated private cleanup login/);
 assert.equal(f.log.some(q=>q.sql.includes('cleanup_delete(')),false);
 assert.equal(f.log.at(-1).sql,'ROLLBACK');assert(f.release() instanceof Error);
});
test('malformed gateway count rolls back, does not pretend deletion',async()=>{
 for(const malformed of [-1,1.5,'5',102]){
  const f=fake({malformed});await assert.rejects(sweepExpiredMultipartCandidate(f.pool,{limit:10,execute:true}),/Invalid cleanup gateway/);
  assert.equal(f.log.at(-1).sql,'ROLLBACK');assert(f.release() instanceof Error);
 }
});
test('failed gateway transaction rolls back and discards connection',async()=>{
 const f=fake({failure:{at:'cleanup_delete(',error:new Error('denied')}});
 await assert.rejects(sweepExpiredMultipartCandidate(f.pool,{execute:true}),/denied/);
 assert.equal(f.log.at(-1).sql,'ROLLBACK');assert(f.release() instanceof Error);
});
test('failed BEGIN does not attempt ROLLBACK',async()=>{
 const f=fake({failure:{at:'BEGIN'}});
 await assert.rejects(sweepExpiredMultipartCandidate(f.pool,{execute:true}),/synthetic failure/);
 assert.deepEqual(f.log.map(x=>x.sql),['BEGIN']);assert(f.release() instanceof Error);
});
test('uncertain COMMIT must discard connection without retry or rollback',async()=>{
 const f=fake({failure:{at:'COMMIT'}});
 await assert.rejects(sweepExpiredMultipartCandidate(f.pool,{execute:true}),/synthetic failure/);
 assert.equal(f.log.at(-1).sql,'COMMIT');assert.equal(f.log.filter(x=>x.sql==='COMMIT').length,1);
 assert.equal(f.log.some(x=>x.sql==='ROLLBACK'),false);assert(f.release() instanceof Error);
});
test('review SQL revokes PUBLIC function access, enforces session_user and batches',()=>{
 const sql=fs.readFileSync(path.join(root,'proposals/DSR_MULTIPART_EXPIRY_CLEANUP_REVIEW_ONLY.sql'),'utf8');
 assert.match(sql,/SECURITY DEFINER/g);assert.match(sql,/session_user\s*<>\s*'basubasa_dsr_multipart_candidate_cleanup'/);
 assert.match(sql,/FOR UPDATE SKIP LOCKED/);assert.match(sql,/LIMIT p_limit/);
 assert.match(sql,/REVOKE ALL ON FUNCTION .*cleanup_delete\(integer\) FROM PUBLIC/);
 assert.match(sql,/GRANT EXECUTE ON FUNCTION .*cleanup_count\(integer\)/);
 assert.match(sql,/AND a\.expires_at<=pg_catalog\.clock_timestamp\(\)/);
 assert.doesNotMatch(sql,/DELETE FROM public\.basubasa_data_subject_requests/i);
 assert.doesNotMatch(sql,/DROP TABLE|CREATE TRIGGER|ALTER TABLE|export_ready\s*=\s*true/i);
});
test('candidate is not a production route, migration, or trusted-writer replacement',()=>{
 const source=fs.readFileSync(path.join(root,'backend/services/dsrMultipartExpiryCleanupCandidate.js'),'utf8');
 assert.doesNotMatch(source,/require\([^)]*(?:routes\/privacy|dsrExportTrustedWriter)/);
 assert.doesNotMatch(source,/http\.request|https\.request|fetch\(/);
 assert.match(source,/INACTIVE\/REVIEW ONLY/);
});
