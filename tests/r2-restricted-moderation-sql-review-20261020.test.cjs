'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const path=require('node:path');
const sql=readFileSync(path.resolve(__dirname,'../review_proposals/20261020_restricted_r2_moderation_lease_REVIEW_ONLY.sql'),'utf8');
test('SQL only installs in exactly named disposable database',()=>{
 assert.match(sql,/current_database\(\) <> 'basubasa_moderation_scratch'/);
 assert.match(sql,/RAISE EXCEPTION 'Disposable moderation scratch database only'/);
});
test('two isolated no-login roles, no direct grants to web login or PUBLIC',()=>{
 assert.match(sql,/CREATE ROLE basubasa_moderation_definer_v1 NOLOGIN NOINHERIT/);
 assert.match(sql,/CREATE ROLE basubasa_moderation_execute_v1 NOLOGIN NOINHERIT/);
 assert.doesNotMatch(sql,/GRANT (?:SELECT|INSERT|UPDATE|DELETE) .* TO basubasa_moderation_execute_v1/);
 assert.doesNotMatch(sql,/GRANT (?:SELECT|INSERT|UPDATE|DELETE) .* TO PUBLIC/);
});
test('stored procedures are SECURITY DEFINER, fixed search path, not executable by PUBLIC',()=>{
 assert.equal((sql.match(/SECURITY DEFINER/g)||[]).length,4);
 assert.equal((sql.match(/SET search_path\s*=\s*pg_catalog/g)||[]).length,4);
 assert.equal((sql.match(/REVOKE ALL ON FUNCTION/g)||[]).length,4);
 assert.equal((sql.match(/GRANT EXECUTE ON FUNCTION/g)||[]).length,4);
});
test('transaction claim holds row lock, enforces attached upload and lease token',()=>{
 assert.match(sql,/FOR UPDATE OF j SKIP LOCKED/);
 assert.match(sql,/receipt\.state='attached'/);
 assert.match(sql,/scanner_lease_token=pg_catalog\.gen_random_uuid\(\)/);
 assert.match(sql,/j\.attempts<3/);
});
test('completion rejects stale token and digest mismatch; videos always go to review',()=>{
 assert.match(sql,/j\.scanner_lease_token=p_token AND j\.status='processing'/);
 assert.match(sql,/r\.expected_sha256=p_sha/);
 assert.match(sql,/p_status='review' AND p_summary->>'scan_type'='sampled_video_frames'/);
 assert.match(sql,/p_summary->'flagged'='false'::jsonb/);
});
test('no upload, public approval or media DELETE writes in transaction SQL',()=>{
 assert.doesNotMatch(sql,/\b(?:INSERT INTO|UPDATE|DELETE FROM)\s+public\.media_assets\b/i);
 assert.doesNotMatch(sql,/\b(?:INSERT INTO|UPDATE|DELETE FROM)\s+public\.basubasa_r2_upload_attempts_review_v1\b/i);
 assert.doesNotMatch(sql,/public_delivery_approved_at\s*=/);
});

test('SQL exhaust recovery cannot approve and clears stale claim evidence',()=>{
 assert.match(sql,/CREATE FUNCTION public\.basubasa_recover_r2_scan_v1/);
 assert.match(sql,/last_error_code='LeaseExpiredRetriesExhausted'/);
 assert.match(sql,/scanner_claim_binding=NULL/);
 assert.match(sql,/scanner_claim_binding=pg_catalog\.jsonb_build_object/);
 assert.match(sql,/m\.object_key = CASE/);
});
