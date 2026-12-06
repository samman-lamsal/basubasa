'use strict';
// Static SQL contract only. Absolutely no PostgreSQL invocation.
const test=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs'), path=require('node:path');
const text=fs.readFileSync(path.join(__dirname,'../review_proposals/20261029_child_safety_preservation_status_REVIEW_ONLY.sql'),'utf8');
test('SQL proposal is fenced, transactional and no physical storage',()=>{
 assert.match(text,/BEGIN;/);assert.match(text,/COMMIT;/);
 assert.doesNotMatch(text,/DELETE\s+FROM\s+public\.media_assets/i);
 assert.match(text,/No SQL execution authorized/);
});
test('SQL checks quarantine trigger dependency',()=>{
 assert.match(text,/basubasa_child_safety_late_evidence_quarantine_v1/);
 assert.match(text,/Child safety prerequisites missing/);
});
test('SQL derives canonical Post and media owner from database',()=>{
 assert.match(text,/FROM public\.posts p WHERE p\.id=NEW\.content_id/);
 assert.match(text,/known_media IS DISTINCT FROM NEW\.media_id/);
 assert.match(text,/media_owner IS DISTINCT FROM NEW\.target_account_id/);
});
test('SQL monotonically prevents false clearing of preservation uncertainty',()=>{
 assert.match(text,/OLD\.preservation_unconfirmed AND NOT NEW\.preservation_unconfirmed/);
 assert.match(text,/NEW\.preservation_unconfirmed\s*:=/);
});
test('SQL rejects unknown seal/queue states and unsafe sealed row',()=>{
 assert.match(text,/Unrecognized child safety deletion state/);
 assert.match(text,/Unrecognized child safety cleanup state/);
 assert.match(text,/did not quarantine deletion seal/);
});
test('SQL does not grant privileged runtime roles or enable service',()=>{
 assert.doesNotMatch(text,/\bGRANT\s+(?:ALL|UPDATE|INSERT|EXECUTE)\b/i);
 assert.doesNotMatch(text,/BASUBASA_TRUSTED_LATE_CHILD_INTAKE_ENABLED\s*=\s*1/);
});
test('absent seal or queue cannot produce a NULL preservation flag',()=>{
 assert.match(text,/COALESCE\(seal_state IN \('deleting','deleted','uncertain'\),false\)/);
 assert.match(text,/COALESCE\(queue_state IN \('tombstoned','retry','complete','uncertain'\),false\)/);
});
test('all identity changes are fenced and FK nullification requires missing parent',()=>{
 assert.match(text,/BEFORE INSERT OR UPDATE\s+ON public\.basubasa_child_safety_reports/);
 for(const field of ['content_type','content_id','media_id','source_report_id','detected_by'])
  assert(text.includes(`NEW.${field} IS DISTINCT FROM OLD.${field}`));
 for(const field of ['target_account_id','intake_actor_id'])
  assert(text.includes(`NOT EXISTS (SELECT 1 FROM public.accounts WHERE id=OLD.${field})`));
});
test('trusted intake records actor and requires an effective quarantine trigger',()=>{
 assert.match(text,/intake_actor_id uuid REFERENCES public.accounts\(id\) ON DELETE SET NULL/);
 assert.match(text,/AND \(tgtype & 7\)=7 AND tgenabled IN \('O','A'\)/);
 assert.match(text,/tgfoid='public.basubasa_late_rights_quarantine_v1\(\)'::regprocedure/);
});
test('legacy single-reason holds cannot satisfy the coordinated schema prerequisite',()=>{
 assert.match(text,/IS DISTINCT FROM ARRAY\['media_id','reason'\]::text\[\]/);
 assert.match(text,/Independent reason-specific holds required/);
});
