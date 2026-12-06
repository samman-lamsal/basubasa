"use strict";
// No pool creation, credentials, installation or publication permissions.
const OPERATIONS = new Map([
 ["SELECT public.basubasa_recover_r2_scan_v1($1::text,$2::integer) AS recovered",2],
 ["SELECT * FROM public.basubasa_claim_r2_scan_v1($1::text)",1],
 ["SELECT public.basubasa_complete_r2_scan_v1($1::uuid,$2::uuid,$3::text,$4::text,$5::jsonb,$6::text) AS applied",6],
 ["SELECT public.basubasa_fail_r2_scan_v1($1::uuid,$2::uuid,$3::text,$4::boolean) AS applied",4]
]);
const CHECK = `SELECT current_database() AS db, current_user AS role,
 session_user AS login, r.rolsuper, r.rolcanlogin, r.rolcreaterole,
 r.rolcreatedb, r.rolreplication, r.rolbypassrls,
 EXISTS(SELECT 1 FROM pg_catalog.pg_roles l WHERE l.rolname=session_user
 AND (l.rolsuper OR l.rolcreaterole OR l.rolcreatedb OR l.rolreplication OR l.rolbypassrls)) AS login_privileged,
 pg_catalog.pg_has_role(session_user,'basubasa_moderation_definer_v1','MEMBER') AS owner_member,
 (pg_catalog.has_schema_privilege(current_user,'public','CREATE') OR
 pg_catalog.has_schema_privilege(session_user,'public','CREATE')) AS schema_create,
 EXISTS(SELECT 1 FROM (VALUES ('public.accounts'),('public.sessions'),
 ('public.media_assets'),('public.media_safety_jobs'),
 ('public.basubasa_r2_upload_attempts_review_v1')) AS t(name)
 WHERE pg_catalog.has_any_column_privilege(current_user,t.name,'SELECT,INSERT,UPDATE,REFERENCES')
 OR pg_catalog.has_table_privilege(current_user,t.name,'DELETE,TRUNCATE,TRIGGER')
 OR pg_catalog.has_any_column_privilege(session_user,t.name,'SELECT,INSERT,UPDATE,REFERENCES')
 OR pg_catalog.has_table_privilege(session_user,t.name,'DELETE,TRUNCATE,TRIGGER')) AS direct_access
 FROM pg_catalog.pg_roles r WHERE r.rolname=current_user`;
function failure(code,cause) {
 const e=new Error(code);e.code=code;
 if(typeof cause?.code==="string"&&/^[0-9A-Z]{5}$/.test(cause.code))e.sqlstate=cause.code;
 return e;
}
function createRestrictedScannerDatabase({pool,login,database}={}) {
 if(!pool||typeof pool.connect!=="function"||
    database!=="basubasa_moderation_scratch"||
    !/^[a-z][a-z0-9_]{0,62}$/.test(login||"")||
    ["basubasa_moderation_definer_v1","basubasa_moderation_execute_v1"].includes(login))
  throw failure("ScannerDatabaseConfigurationInvalid");
 return Object.freeze({async query(sql,params) {
  if(!OPERATIONS.has(sql)||!Array.isArray(params)||params.length!==OPERATIONS.get(sql))
   throw failure("ScannerOperationDenied");
  let client,open=false,discard=false,stage="CONNECT";
  try {
   client=await pool.connect();
   stage="BEGIN";open=true;await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
   await client.query("SET LOCAL ROLE basubasa_moderation_execute_v1");
   await client.query("SET LOCAL lock_timeout='5s'; SET LOCAL statement_timeout='15s'; SET LOCAL idle_in_transaction_session_timeout='20s'");
   await require('./scannerChildSafetyBoundary').assertInstalled(client);
   stage="ROLE";const result=await client.query(CHECK);const r=result.rows?.[0];
   if(result.rows?.length!==1||r.db!==database||r.role!=="basubasa_moderation_execute_v1"||r.login!==login||
      ["rolsuper","rolcanlogin","rolcreaterole","rolcreatedb","rolreplication","rolbypassrls","login_privileged","owner_member","schema_create","direct_access"].some(k=>r[k]!==false))
    throw failure("ScannerRoleBoundaryInvalid");
   stage="OPERATION";const value=await client.query(sql,params);
   stage="COMMIT";await client.query("COMMIT");open=false;return value;
  }catch(e){
   // COMMIT acknowledgement failure is uncertain: never retry or reuse client.
   if(stage==="COMMIT")discard=true;
   if(open&&!discard){try{await client.query("ROLLBACK");}catch{discard=true;}}
   throw failure("ScannerDatabase"+stage+"Failed",e);
  }finally{if(client)client.release(discard);}
 }});
}
module.exports={createRestrictedScannerDatabase};
