'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {tableEvidence}=require('../tools/catalog-coverage.cjs');
const root=path.join(__dirname,'..');
const sql=fs.readFileSync(path.join(root,'review_proposals/video_attachment_catalog_v2_READ_ONLY.sql'),'utf8');
const code=sql.replace(/--[^\r\n]*/g,'');
test('historical executed collector bytes remain pinned',()=>{
  const bytes=fs.readFileSync(path.join(root,'review_proposals/video_attachment_catalog_READ_ONLY.sql'));
  assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'),'d8d3c48a5ab8fcb704b0cffcdc4480f7849e8f01ea2a8556cc8fd70f08c4455a');
});
test('proposal retains read-only transaction, timeouts, fixed search path and rollback',()=>{
  assert.match(code,/BEGIN TRANSACTION READ ONLY;/);assert.match(code,/statement_timeout = '15s'/);
  assert.match(code,/lock_timeout = '2s'/);assert.match(code,/search_path = pg_catalog/);assert.match(code,/ROLLBACK;\s*$/);
  assert.doesNotMatch(code,/\b(?:INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|GRANT|REVOKE|COPY|CALL|DO|COMMIT)\b/i);
});
test('correct safety name and provenance ledgers are explicitly requested',()=>{
  assert.match(code,/\('media_safety_jobs'\)/);assert.doesNotMatch(code,/basubasa_media_safety_jobs/);
  assert.match(code,/\('basubasa_r2_readback_observations_review_v1'\)/);
  assert.match(code,/\('basubasa_media_object_key_reservations_v1'\)/);
  assert.match(code,/'table_coverage'/);assert.match(code,/'role_coverage'/);
});
test('query reads catalogs only and exports no sequence values or credential catalogs',()=>{
  assert.doesNotMatch(code,/\b(?:FROM|JOIN)\s+public\./i);
  assert.doesNotMatch(code,/pg_authid|rolpassword|last_value|nextval|setval|pg_read_file|dblink|lo_export/i);
  assert.match(code,/'owned_sequences'/);assert.match(code,/'identity',a.attidentity/);
  assert.match(code,/'settings_sha256'/);assert.match(code,/'definition_sha256'/);
});
function sample(present=true){return {format:'basubasa-video-attachment-catalog-v2',table_coverage:[{schema:'public',name:'media_safety_jobs',present}],tables:present?[{name:'media_safety_jobs'}]:null};}
test('old collector does not establish missing corrected table',()=>{
  assert.equal(tableEvidence({format:'basubasa-video-attachment-catalog-v1',tables:[]},'media_safety_jobs'),'UNCOLLECTED');
});
test('unrequested names are uncollected even with empty results',()=>{
  assert.equal(tableEvidence(sample(),'unrequested'),'UNCOLLECTED');
});
test('requested absence is distinct from successful acceptance',()=>{
  assert.equal(tableEvidence(sample(false),'media_safety_jobs'),'ABSENT_IN_REQUESTED_SCOPE');
  assert.equal(tableEvidence(sample(),'media_safety_jobs'),'PRESENT_UNVERIFIED');
});
test('inconsistent or duplicate evidence is invalid',()=>{
  const a=sample();a.tables=[];assert.equal(tableEvidence(a,'media_safety_jobs'),'INVALID');
  const b=sample(false);b.tables=[{name:'media_safety_jobs'}];assert.equal(tableEvidence(b,'media_safety_jobs'),'INVALID');
  const c=sample();c.table_coverage.push(c.table_coverage[0]);assert.equal(tableEvidence(c,'media_safety_jobs'),'INVALID');
});
