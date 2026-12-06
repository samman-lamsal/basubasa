'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const root=path.join(__dirname,'..'),read=p=>fs.readFileSync(path.join(root,p));
const sql=read('review_proposals/attachment_nologin_owner_acceptance_CLONE_ONLY.sql').toString();
const runner=read('tools/run_attachment_owner_clone_REVIEW_ONLY.py').toString();
test('runner pins owner acceptance bytes and remains separately approved',()=>{
 assert.ok(runner.includes(crypto.createHash('sha256').update(Buffer.from(sql)).digest('hex')));
 assert.ok(runner.includes('--approved-fresh-clone-owner-test'));
 assert.ok(runner.includes('ATTACHMENT_NOLOGIN_OWNER_RESULT_20261019.json'));
 assert.ok(runner.includes('CLEANUP_OID_MISMATCH'));
});
test('only two functions transfer to restricted owner with column-scoped locking grant',()=>{
 assert.equal((sql.match(/ALTER FUNCTION/g)||[]).length,2);
 assert.match(sql,/GRANT SELECT\(id,deleted_at\),UPDATE\(id\) ON public.media_assets TO __GUARD_OWNER__/);
 assert.match(sql,/REVOKE CREATE ON SCHEMA public FROM __GUARD_OWNER__/);
 assert.match(sql,/NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS/);
 assert.doesNotMatch(sql,/GRANT\s+__GUARD_OWNER__\s+TO/i);
});
test('all eight named checks required and both roles rolled back',()=>{
 const checks=[...sql.matchAll(/SELECT 'PASS:([a-z_]+)'/g)].map(m=>m[1]);assert.equal(checks.length,8);
 for(const name of checks)assert.ok(runner.includes(`'${name}'`));
 assert.match(sql,/ROLLBACK;[\s\S]*rolname IN \('__TEST_ROLE__','__GUARD_OWNER__'\)/);
});
