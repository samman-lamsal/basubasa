'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const root=path.join(__dirname,'..');
const read=p=>fs.readFileSync(path.join(root,p));
const runner=read('tools/run_attachment_helper_clone_REVIEW_ONLY.py').toString();
const suite=read('review_proposals/attachment_helper_privilege_acceptance_CLONE_ONLY.sql').toString();
test('all four execution dependencies have exact pins',()=>{
 for(const file of ['tools/disposable_catalog_preflight.py','runner/references/schema-only.sql','review_proposals/20261019_attachment_helper_public_execute_CLONE_ONLY.sql','review_proposals/attachment_helper_privilege_acceptance_CLONE_ONLY.sql']){
  assert.ok(runner.includes(crypto.createHash('sha256').update(read(file)).digest('hex')));
 }
});
test('fresh clone authorization, OID cleanup, no-force deletion and startup ambiguity controls',()=>{
 assert.ok(runner.includes('--approved-fresh-clone-helper-test'));assert.ok(runner.includes('CLEANUP_OID_MISMATCH'));
 assert.ok(runner.includes('if create_attempted and not created:'));assert.ok(runner.includes("secrets.token_hex(8)"));
 assert.doesNotMatch(runner,/WITH\s*\(FORCE\)|DROP ROLE|os\.environ|\.pgpass/);
 assert.ok(runner.includes("REPORT.open('x')"));assert.ok(runner.includes("report['release']='NO_GO'"));
});
test('six named SQL checks correspond exactly to runner expectation',()=>{
 const checks=[...suite.matchAll(/SELECT 'PASS:([a-z_]+)'/g)].map(m=>m[1]);assert.equal(checks.length,6);
 for(const name of checks)assert.ok(runner.includes(`'${name}'`));
 assert.match(suite,/ROLLBACK;[\s\S]*fixture_and_role_rollback/);
 assert.match(suite,/EXCEPTION WHEN insufficient_privilege/);assert.match(suite,/EXCEPTION WHEN check_violation/);
 assert.match(suite,/NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS/);
});
