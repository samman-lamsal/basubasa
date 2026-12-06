"use strict";
// Tests for the disposable-only SQL artifact. The live PG test is separate.
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const base=path.resolve(__dirname,'..');
const sql=fs.readFileSync(path.join(base,'review_proposals/20261020_journal_cross_claim_definer_SCRATCH_REVIEW_ONLY.sql'),'utf8');
const v5=fs.readFileSync(path.join(base,'tools/BASUBASA_REAL_VIDEO_PG18_ASSEMBLY_V5_20261020.py'),'utf8');
test('only executable in constrained new PG18 scratch database',()=>{
  assert.match(sql,/current_database\(\) !~ '\^basubasa_staging_/);
  assert.match(sql,/inet_server_addr\(\) IS NOT NULL/);
  assert.match(sql,/current_setting\('data_directory'\)/);
  assert.match(sql,/JOURNAL_CROSS_CLAIM_TRIGGER_DRIFT/);
});
test('single atomic transaction with preflight and post privilege audit',()=>{
  assert.match(sql,/^BEGIN;/m);
  assert.match(sql,/END \$audit\$;\s*COMMIT;/);
  assert.match(sql,/JOURNAL_CROSS_CLAIM_PRIVILEGE_AUDIT_FAILED/);
});
test('definer is a separate nonlogin limited role',()=>{
  assert.match(sql,/CREATE ROLE basubasa_r2_key_claim_guard\s+NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE/);
  assert.match(sql,/SECURITY DEFINER;/);
  assert.match(sql,/SET search_path = pg_catalog, pg_temp;/);
  assert.match(sql,/REVOKE CREATE ON SCHEMA public FROM basubasa_r2_key_claim_guard;/);
});
test('historical key ledger access is column-limited, no writes granted',()=>{
  assert.match(sql,/GRANT SELECT \(storage_provider,object_key\)/);
  assert.doesNotMatch(sql,/GRANT (?:INSERT|UPDATE|DELETE|ALL)\b/i);
  assert.match(sql,/has_table_privilege\('basubasa_r2_key_claim_guard',[\s\S]*?'UPDATE'\)/);
});
test('web/journal/video logins receive no ledger SELECT',()=>{
  for(const role of ['basubasa_r2_video_worker','basubasa_r2_video_login','basubasa_web_staging'])
    assert.match(sql,new RegExp("has_table_privilege\\('"+role+"'"));
});
test('runner executes reviewed SQL file, pinned to actual SHA256',()=>{
  const digest=crypto.createHash('sha256').update(sql).digest('hex');
  assert.match(v5,new RegExp(digest));
  assert.match(v5,/sql\(db,claim_sql,'INSTALL_CROSS_CLAIM_READ_ONLY_DEFINER'\)/);
  assert.doesNotMatch(v5,/claim_guard_sql=f"""/);
});
