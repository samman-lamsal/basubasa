"use strict";
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const migration=fs.readFileSync(path.join(__dirname,'../backend/migrations/20261024_dsr_export_cleanup_security_definer.sql'),'utf8');
const source=fs.readFileSync(path.join(__dirname,'../backend/services/dsrExportRetention.js'),'utf8');
test('definer function only authorizes direct worker login',()=>{
  assert.equal((migration.match(/session_user <> 'basubasa_dsr_export_worker'/g)||[]).length,2);
  assert.equal((migration.match(/RETURNS integer LANGUAGE plpgsql SECURITY DEFINER/g)||[]).length,2);
  assert.equal((migration.match(/SET search_path = pg_catalog, pg_temp/g)||[]).length,2);
});
test('cleanup DELETE remains bounded and skip locked',()=>{
  assert.match(migration,/LIMIT p_limit FOR UPDATE SKIP LOCKED/);
  assert.match(migration,/p_limit < 1 OR p_limit > 100/);
  assert.match(migration,/a\.expires_at<=pg_catalog\.clock_timestamp\(\)/);
});
test('no public function execution or direct worker table grants',()=>{
  assert.equal((migration.match(/REVOKE ALL ON FUNCTION/g)||[]).length,2);
  assert.match(migration,/REVOKE ALL ON TABLE public\.basubasa_dsr_export_artifacts/);
  assert.equal((migration.match(/GRANT EXECUTE ON FUNCTION/g)||[]).length,2);
  assert.doesNotMatch(migration,/GRANT\s+(UPDATE|DELETE|INSERT)\s+ON TABLE/);
});
test('ordinary web session cannot SET ROLE to worker by an accidental membership',()=>{
  assert.match(migration,/pg_has_role\('socialapp','basubasa_dsr_export_worker','MEMBER'\)/);
  assert.match(migration,/rolcanlogin AND NOT rolsuper/);
  assert.match(migration,/artifact_owner <> CURRENT_USER/);
});
test('worker source never accesses artifact table directly',()=>{
  assert.doesNotMatch(source,/FROM public\.basubasa_dsr_export_artifacts/);
  assert.doesNotMatch(source,/DELETE FROM public\.basubasa_dsr_export_artifacts/);
  assert.match(source,/SELECT public\.basubasa_dsr_export_cleanup_count\(\$1::integer\)/);
  assert.match(source,/SELECT public\.basubasa_dsr_export_cleanup_delete\(\$1::integer\)/);
});
