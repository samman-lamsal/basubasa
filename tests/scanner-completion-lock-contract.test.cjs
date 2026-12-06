"use strict";
// Source contracts only. They do not prove PostgreSQL lock acquisition or grants.
const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),path=require("node:path");
const sql=fs.readFileSync(path.join(__dirname,"../review_proposals/20261020_restricted_r2_moderation_lease_REVIEW_ONLY.sql"),"utf8").replace(/\r\n/g,'\n');
const complete=sql.split("CREATE FUNCTION public.basubasa_complete_r2_scan_v1(")[1].split("CREATE FUNCTION public.basubasa_fail_r2_scan_v1(")[0];
test("finalizer establishes account/media/receipt locks before job update",()=>{
 const pieces=["SELECT m.owner_account_id INTO discovered_owner","pg_advisory_xact_lock","PERFORM a.id","PERFORM m.id","PERFORM r.media_id","UPDATE public.media_safety_jobs j"];
 let last=-1;for(const x of pieces){const i=complete.indexOf(x);assert.ok(i>last,x);last=i;}
 assert.equal((complete.match(/FOR SHARE;/g)||[]).length,3);
 assert.doesNotMatch(complete,/SKIP LOCKED|NOWAIT|LOCK TABLE|pg_advisory_lock\(/);
});
test("account advisory namespace matches existing JS writers",()=>{
 const js=fs.readFileSync(path.join(__dirname,"../backend/services/accountScopedCoordination.js"),"utf8");
 for(const token of ["basubasa:auth-account:v1:","715005"]) {assert.ok(js.includes(token));assert.ok(complete.includes(token));}
});
test("ownership changes refuse instead of adding a second unordered account lock",()=>{
 assert.match(complete,/m\.owner_account_id=discovered_owner/);
 assert.match(complete,/r\.owner_account_id=discovered_owner/);
 assert.equal((complete.match(/pg_advisory_xact_lock/g)||[]).length,1);
 assert.equal((complete.match(/IF NOT FOUND[^;]*RETURN false; END IF;/g)||[]).length,4);
});
test("lease and token are checked after blocking locks; mismatch cannot clear job",()=>{
 const update=complete.slice(complete.indexOf("UPDATE public.media_safety_jobs j"));
 assert.match(update,/j\.scanner_lease_token=p_token AND j\.status='processing'/);
 assert.match(update,/j\.lease_expires_at > clock_timestamp\(\)/);
 assert.match(update,/j\.scanner_claim_binding=pg_catalog\.jsonb_build_object/);
 assert.match(update,/RETURN changed_count=1/);
});
test("no sensitive eligibility writes and only identifier locking privileges",()=>{
 assert.match(sql,/GRANT UPDATE \(id\) ON public\.accounts, public\.media_assets\s+TO basubasa_moderation_definer_v1/);
 assert.match(sql,/GRANT UPDATE \(media_id\) ON public\.basubasa_r2_upload_attempts_review_v1\s+TO basubasa_moderation_definer_v1/);
 assert.doesNotMatch(complete,/(?:UPDATE|DELETE FROM)\s+public\.(?:accounts|media_assets|basubasa_r2_upload_attempts_review_v1)\b/);
 assert.doesNotMatch(sql,/GRANT UPDATE[^;]*TO basubasa_moderation_execute_v1/);
});
test("fresh statement snapshots are an explicit SQL and adapter contract",()=>{
 assert.match(complete,/current_setting\('transaction_isolation'\) <> 'read committed'/);
 assert.match(complete,/ERRCODE='25001'/);
 const adapter=fs.readFileSync(path.join(__dirname,"../backend/services/restrictedScannerDatabase.js"),"utf8");
 assert.match(adapter,/BEGIN ISOLATION LEVEL READ COMMITTED/);
});
test("completion remains non-publishing and original lease recovery functions are unchanged",()=>{
 const prior=fs.readFileSync(path.join(__dirname,"../evidence/stage1-scanner-locks-20261020/moderation.sql.before"),"utf8").replace(/\r\n/g,'\n');
 const tail=x=>x.slice(x.indexOf("CREATE FUNCTION public.basubasa_fail_r2_scan_v1("));
 assert.equal(tail(sql),tail(prior));
 assert.doesNotMatch(complete,/public_delivery_status\s*=|public_delivery_approved_at\s*=/);
});
