'use strict';
// Catalog reads only. Never initializes a pool, provider, or deployment flag.
async function assertInstalled(db){
 const result=await db.query(`SELECT count(*)::int AS n FROM pg_trigger t
 JOIN pg_proc p ON p.oid=t.tgfoid JOIN pg_roles r ON r.oid=p.proowner
 WHERE to_regprocedure('public.basubasa_admit_story_evidence_v1(uuid)') IS NOT NULL AND NOT t.tgisinternal AND t.tgenabled IN ('O','A') AND p.prosecdef
 AND p.pronamespace='public'::regnamespace
 AND NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE')
 AND EXISTS(SELECT 1 FROM unnest(p.proconfig) c WHERE replace(c,' ','')='search_path=pg_catalog,pg_temp')
 AND NOT EXISTS(SELECT 1 FROM pg_auth_members WHERE roleid=r.oid)
 AND NOT EXISTS (SELECT 1 FROM (VALUES
 ('basubasa_child_safety_reports','basubasa_child_safety_late_evidence_quarantine_v1','basubasa_late_rights_quarantine_v1',23),
 ('basubasa_child_safety_reports','basubasa_child_safety_preservation_snapshot_v1','basubasa_child_safety_preservation_snapshot_v1',23),
 ('basubasa_media_cleanup_holds','basubasa_cleanup_hold_guard_v1','basubasa_cleanup_hold_guard_v1',23),
 ('basubasa_media_deletion_seals_v1','basubasa_seal_media_nowait_v1','basubasa_seal_media_nowait_v1',23),
 ('basubasa_media_deletion_seals_v1','basubasa_media_seal_state_fence_v1','basubasa_media_seal_state_fence_v1',31)
 ) AS required(tab,trig,fn,kind) WHERE NOT EXISTS (SELECT 1 FROM pg_trigger x JOIN pg_proc f ON f.oid=x.tgfoid
 WHERE x.tgrelid=to_regclass('public.'||required.tab) AND x.tgname=required.trig
 AND x.tgtype=required.kind AND x.tgenabled IN ('O','A') AND NOT x.tgisinternal
 AND f.pronamespace='public'::regnamespace AND f.proname=required.fn))
 AND r.rolname='basubasa_child_scan_owner' AND NOT r.rolcanlogin AND NOT r.rolsuper AND NOT r.rolbypassrls
 AND ((t.tgrelid='public.media_safety_jobs'::regclass AND t.tgname='basubasa_scan_child_enforce' AND t.tgtype=19
 AND p.proname='basubasa_scan_child_enforce') OR
 (t.tgrelid='public.media_assets'::regclass AND t.tgname='basubasa_scan_child_publish_guard' AND t.tgtype=19
 AND p.proname='basubasa_scan_child_publish_guard'))`);
 if(result.rowCount!==1||result.rows[0]?.n!==2)throw Object.assign(Error('Scanner child-safety enforcement unavailable'),{code:'SCANNER_CHILD_ENFORCEMENT_UNAVAILABLE'});
}
module.exports={assertInstalled};
