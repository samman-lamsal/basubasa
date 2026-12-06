'use strict';
// Offline review only; no DB or network, release latch remains closed.
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const root=path.join(__dirname,'..');
const read=p=>fs.readFileSync(path.join(root,p),'utf8');
const sql=read('review_proposals/20261017_r2_image_owner_admission_grants_REVIEW_ONLY.sql').split('\n').filter(line=>!line.trimStart().startsWith('--')).join('\n');
const attached=read('review_proposals/r2AttestedImageAttachment_REVIEW_ONLY.cjs');
const route=read('backend/services/r2AttestedImageRouteReview.js');
const media=read('backend/routes/media.js');
test('review SQL keeps account UPDATE entirely away from the upload worker',()=>{
 assert.match(sql,/CREATE ROLE basubasa_image_owner_lock_definer\s+NOLOGIN/);
 assert.match(sql,/GRANT SELECT\s*\(id, account_type, status, auth_version,/);
 assert.match(sql,/UPDATE\s*\(updated_at\)\s+ON TABLE public\.accounts TO basubasa_image_owner_lock_definer/);
 assert.match(sql,/REVOKE SELECT\s*\(id, account_type, status, auth_version,/);
 assert.doesNotMatch(sql,/GRANT\s+UPDATE\s*\([^)]*\)\s+ON TABLE public\.accounts TO basubasa_r2_image_worker/i);
 assert.doesNotMatch(sql,/GRANT\s+ALL\s+ON TABLE public\.accounts TO basubasa_r2_image_worker/i);
});
test('SECURITY DEFINER limits admission to a boolean with pinned SQL path',()=>{
 assert.match(sql,/RETURNS boolean\s+LANGUAGE plpgsql\s+SECURITY DEFINER\s+SET search_path = pg_catalog, pg_temp/);
 assert.match(sql,/FROM public\.accounts AS a[\s\S]*?FOR SHARE OF a/);
 assert.match(sql,/REVOKE ALL ON FUNCTION public\.basubasa_image_owner_admission_review_v1\(uuid,text,integer\)\s+FROM PUBLIC/);
 assert.match(sql,/GRANT EXECUTE ON FUNCTION public\.basubasa_image_owner_admission_review_v1\(uuid,text,integer\)\s+TO basubasa_r2_image_worker/);
 assert.match(sql,/a\.status = 'active'/);
 assert.match(sql,/a\.auth_version = p_auth_version/);
 assert.match(sql,/a\.deletion_requested_at IS NULL/);
 assert.doesNotMatch(sql,/\bUPDATE\s+public\.accounts\s+SET\b/i);
});
test('revalidation runs within the media transaction before SQL insert',()=>{
 const tx=attached.indexOf('rightsReviewTransaction(pool, async client');
 const check=attached.indexOf('basubasa_image_owner_admission_review_v1(');
 const mediaInsert=attached.indexOf('INSERT INTO public.media_assets');
 assert.ok(tx>=0 && check>tx && mediaInsert>check);
 assert.match(attached,/admission\?\.rowCount!==1 \|\| admission\.rows\?\.\[0\]\?\.allowed!==true/);
 assert.doesNotMatch(attached,/FROM public\.accounts WHERE id=\$1::uuid FOR SHARE/);
});
test('denied account or generation causes safe error, never an attachment',()=>{
 assert.match(attached,/R2_IMAGE_OWNER_REVALIDATION_REQUIRED/);
 assert.match(attached,/authenticatedAccountId,authenticatedAccountType,authenticatedAuthVersion/);
 assert.match(sql,/a\.account_type = p_account_type/);
 assert.match(sql,/a\.email_verified_at IS NOT NULL/);
 assert.match(sql,/a\.deactivated_at IS NULL/);
});
test('trusted auth version carried from authenticated principal, not request body',()=>{
 assert.equal((media.match(/authVersion:\s*req\.user\.authVersion/g)||[]).length,2);
 assert.match(route,/authenticatedAuthVersion,authenticatedSessionId,purpose,width,height/);
 assert.doesNotMatch(media,/authVersion:\s*req\.body\./);
});
test('owner admission code cannot publish, change accounts or perform R2 deletion',()=>{
 assert.doesNotMatch(attached,/UPDATE\s+public\.accounts|DELETE\s+FROM\s+public\.accounts|deleteObject\s*\(/i);
 assert.match(route,/const RELEASE_APPROVED_IN_SOURCE = false/);
 assert.doesNotMatch(sql,/public_delivery_approved_at|media_safety_jobs|deleteObject/i);
});
