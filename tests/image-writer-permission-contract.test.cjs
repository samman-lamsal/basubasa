'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const root=path.join(__dirname,'..','review_proposals');
const base=fs.readFileSync(path.join(root,'20261017_r2_journal_media_key_link_REVIEW_ONLY.sql'),'utf8');
const guard=fs.readFileSync(path.join(root,'image_deferred_guard_owner_BLOCKED.sql'),'utf8');
const writer=fs.readFileSync(path.join(root,'session_bound_image_writer_BLOCKED.sql'),'utf8');

test('baseline safety enqueue is invoker and must remain part of atomic attachment',()=>{
 const schema=fs.readFileSync(path.join(root,'../runner/references/schema-only.sql'),'utf8');
 const fn=schema.match(/CREATE FUNCTION public\.basubasa_enqueue_media_safety_job\(\)[^]*?END;\s*\$\$;/);
 assert.ok(fn);assert.doesNotMatch(fn[0],/SECURITY DEFINER/);
 assert.match(fn[0],/INSERT INTO public\.media_safety_jobs/);
 assert.match(fn[0],/ON CONFLICT \(media_id\) DO NOTHING/);
 const table=schema.match(/CREATE TABLE public\.media_safety_jobs \([^]*?\n\);/);
 assert.ok(table);assert.doesNotMatch(table[0],/nextval|GENERATED/);
 assert.match(schema,/CREATE TRIGGER basubasa_media_safety_enqueue AFTER INSERT OR UPDATE OF status/);
});
test('guard pins the exact reviewed deferred body and bucket helper, not an assumed installed function',()=>{
 for(const [name,tag] of [['basubasa_r2_media_commit_attach_fence_review_v1','guard'],['basubasa_r2_bucket_for_key_review_v1','body']]){
  const re=new RegExp(`CREATE OR REPLACE FUNCTION public\\.${name}\\([^]*?AS \\$${tag}\\$([^]*?)\\$${tag}\\$;`);
  const match=base.match(re);assert.ok(match,name);
  const hash=crypto.createHash('sha256').update(match[1].replaceAll('\r','')).digest('hex');assert.ok(guard.includes(hash));
 }
 assert.match(guard,/pg_catalog\.pg_proc/);assert.match(guard,/t\.tgdeferrable AND t\.tginitdeferred/);
});
test('deferred timing is preserved with dedicated NOLOGIN read-only owner',()=>{
 assert.match(guard,/NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS/);
 assert.match(guard,/GRANT SELECT\(media_id,object_key,bucket_kind,owner_account_id,expected_bytes,state\)/);
 assert.match(guard,/SET search_path=pg_catalog,pg_temp/);
 assert.doesNotMatch(guard,/SET CONSTRAINTS|DISABLE TRIGGER|DROP TRIGGER|GRANT (?:INSERT|UPDATE|DELETE|ALL)/);
 assert.match(guard,/REVOKE CREATE ON SCHEMA public/);
 assert.match(guard,/REVOKE ALL ON FUNCTION[^]*FROM PUBLIC/);
});
test('owner proposal cannot install and refuses unexpected RLS or existing helper behavior',()=>{
 assert.ok(guard.indexOf('IMAGE_DEFERRED_GUARD_CLONE_INSTALLER_NOT_APPROVED')<guard.indexOf('CREATE ROLE'));
 assert.match(guard,/relrowsecurity OR relforcerowsecurity/);
 assert.match(guard,/NOT p\.prosecdef/);assert.match(guard,/ROLLBACK;\s*$/);
 assert.doesNotMatch(guard,/GRANT [^;]* TO (?:PUBLIC|basubasa_r2_image_worker|basubasa_web)/);
});
test('writer uses explicit projections supporting column-level grants',()=>{
 assert.doesNotMatch(writer,/SELECT\s+\*|RETURNING\s+\*|%ROWTYPE/);
 assert.match(writer,/observed_bytes,observed_etag INTO j/);
 assert.match(writer,/public_delivery_approved_at,deleted_at INTO m/);
 assert.match(writer,/expected_sha256,state INTO j/);
 assert.doesNotMatch(writer,/UPDATE public\.accounts|UPDATE public\.sessions|GRANT /);
});
