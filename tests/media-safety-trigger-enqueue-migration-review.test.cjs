'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const root=path.resolve(__dirname,'..');
const sql=fs.readFileSync(path.join(root,'review_proposals/20261017_media_safety_trigger_boundary_REVIEW_ONLY.sql'),'utf8');
const route=fs.readFileSync(path.join(root,'backend/services/r2AttestedImageRouteReview.js'),'utf8');
const owner='basubasa_media_safety_enqueue_owner';
test('migration is review-only and image upload release latch stays false',()=>{
 assert.match(sql,/SECURITY REVIEW PROPOSAL -- NOT AUTHORIZED FOR DEPLOYMENT/);
 assert.match(route,/const RELEASE_APPROVED_IN_SOURCE = false/);
 assert.doesNotMatch(route,/20261017_media_safety_trigger_boundary/);
});
test('proposed transaction fails closed if the safety role or prerequisites are unexpected',()=>{
 assert.match(sql,/^BEGIN;/m);assert.match(sql,/COMMIT;\s*$/);
 assert.match(sql,/SAFETY_ENQUEUE_ROLE_ALREADY_EXISTS_REVIEW_REQUIRED/);
 assert.match(sql,/SAFETY_ENQUEUE_SCHEMA_NOT_READY/);
});
test('dedicated safety owner is non-login and cannot bypass RLS or manage roles',()=>{
 assert.match(sql,new RegExp('CREATE ROLE '+owner+'\\s+NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS\\s+NOINHERIT;'));
 assert.doesNotMatch(sql,/GRANT\s+(?:ALL|UPDATE|DELETE|TRUNCATE)\s+ON\s+(?:TABLE\s+)?public\.media_safety_jobs\b/i);
});
test('only media_id access is granted to the safety enqueue owner',()=>{
 assert.match(sql,/GRANT INSERT\(media_id\), SELECT\(media_id\)\s+ON TABLE public\.media_safety_jobs TO basubasa_media_safety_enqueue_owner;/);
 assert.doesNotMatch(sql,/GRANT\s+[^;]*\b(?:clear|status|result_summary|completed_at)\b[^;]*\bTO\b/i);
});
test('SECURITY DEFINER trigger uses pinned search_path and public-qualified object',()=>{
 assert.match(sql,/LANGUAGE plpgsql\s+SECURITY DEFINER\s+SET search_path = pg_catalog, pg_temp/);
 assert.match(sql,/INSERT INTO public\.media_safety_jobs\(media_id\)\s+VALUES \(NEW\.id\)/);
 assert.match(sql,/ON CONFLICT \(media_id\) DO NOTHING/);
 assert.doesNotMatch(sql,/INSERT INTO public\.media_safety_jobs\s*\(media_id,\s*status\)/i);
});
test('the safety trigger never publishes or approves media, and preserves original queue conditions',()=>{
 for(const x of ['NEW.status', 'NEW.deleted_at', 'NEW.media_type','NEW.storage_provider','OLD.status'])assert.ok(sql.includes(x));
 assert.doesNotMatch(sql,/UPDATE\s+public\.media_safety_jobs\s+SET\s+status\s*=\s*['"]clear['"]/i);
 assert.doesNotMatch(sql,/public_delivery_approved_at\s*=/i);
 assert.doesNotMatch(sql,/DELETE\s+FROM\s+public\.media_assets/i);
});
test('function owner is restricted and public EXECUTE is revoked',()=>{
 assert.match(sql,/ALTER FUNCTION public\.basubasa_enqueue_media_safety_job\(\)\s+OWNER TO basubasa_media_safety_enqueue_owner;/);
 assert.match(sql,/REVOKE ALL ON FUNCTION public\.basubasa_enqueue_media_safety_job\(\) FROM PUBLIC;/);
});
test('proposed SQL is not a registered active backend migration',()=>{
 const migrations=fs.readdirSync(path.join(root,'backend/migrations'));
 assert.equal(migrations.some(x=>x.includes('safety_trigger_boundary')),false);
 assert.equal(fs.existsSync(path.join(root,'backend/migrations/20261017_media_safety_trigger_boundary_REVIEW_ONLY.sql')),false);
});
