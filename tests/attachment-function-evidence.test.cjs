'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const root=path.join(__dirname,'..'),read=p=>fs.readFileSync(path.join(root,p));
const hash=b=>crypto.createHash('sha256').update(b).digest('hex');
const binding=JSON.parse(read('review_proposals/attachment_function_source_binding_20261019.json').toString().replace(/^\uFEFF/,''));
const sql=read('review_proposals/attachment_function_evidence_READ_ONLY.sql').toString();
test('all 14 source body bindings match immutable baseline bytes',()=>{
 const bytes=read('runner/references/schema-only.sql');assert.equal(hash(bytes),binding.schemaSha256);
 const matches=[...bytes.toString().matchAll(/^CREATE FUNCTION public\.([a-z0-9_]+)\(([^)]*)\) RETURNS [^\r\n]+\r?\n.*?    AS \$\$([\s\S]*?)\$\$;/gms)];
 assert.equal(matches.length,14);assert.equal(binding.functions.length,14);
 for(const m of matches){const signature=`public.${m[1]}(${m[2]?'uuid':''})`;const b=binding.functions.find(f=>f.signature===signature);assert.ok(b);assert.equal(b.sourceBodySha256,hash(m[3]));assert.ok(sql.includes(`('${signature}')`));}
});
test('read-only scope excludes raw source/settings and application rows',()=>{
 const code=sql.replace(/--[^\r\n]*/g,'');assert.match(code,/BEGIN TRANSACTION READ ONLY;/);assert.match(code,/ROLLBACK;\s*$/);
 assert.doesNotMatch(code,/\b(?:CREATE|ALTER|DROP|INSERT|UPDATE|DELETE|GRANT|REVOKE|CALL|COPY|COMMIT)\b/i);
 assert.doesNotMatch(code,/\b(?:FROM|JOIN)\s+public\./i);
 assert.match(code,/sha256\(pg_catalog.convert_to\(s.prosrc/);
 assert.match(code,/'other_settings_count'/);assert.match(code,/'expected_search_path'/);
});
test('wrapper pins exact SQL and preserves explicit approval, target and cleanup checks',()=>{
 const s=read('tools/collect_attachment_function_evidence_REVIEW_ONLY.py').toString();
 assert.ok(s.includes(hash(Buffer.from(sql))));assert.ok(s.includes('--separately-approved-function-evidence-collection'));
 assert.ok(s.includes('7697476105052769041'));assert.ok(s.includes('PID_CHANGED_REFUSING_STOP'));
 assert.ok(s.includes('ATTACHMENT_FUNCTION_EVIDENCE_COLLECTED_20261019.json'));
 assert.ok(s.includes("OUTPUT.open('xb')"));assert.ok(s.includes("'independently_reviewed': False"));
});
test('revocation proposal binds every known body and refuses non-disposable targets',()=>{
 const s=read('review_proposals/20261019_attachment_helper_public_execute_CLONE_ONLY.sql').toString();
 for(const f of binding.functions){assert.ok(s.includes(f.signature));assert.ok(s.includes(f.sourceBodySha256));}
 assert.ok(s.includes('__APPROVED_DISPOSABLE_DATABASE__'));assert.ok(s.includes('^basubasa_q5g_[0-9a-f]{16}$'));
 assert.ok(s.includes('Explicit helper grants require review'));
 assert.ok(s.includes('PUBLIC execute revocation unconfirmed'));
 const code=s.replace(/--[^\r\n]*/g,'');assert.doesNotMatch(code,/\bGRANT\b/i);
 assert.match(code,/REVOKE ALL ON FUNCTION %s FROM PUBLIC/);
});
