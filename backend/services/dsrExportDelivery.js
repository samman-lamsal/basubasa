'use strict';
// Authenticated, account-bound DSR export delivery from private, encrypted DB
// artifacts. Artifact creation and retention purging are separate pending gates.
const {openExport,validId}=require('./dsrExportEnvelope');
class DsrExportError extends Error {
  constructor(status,message){super(message);this.name='DsrExportError';this.status=status;}
}
function actorOk(user){return user && validId(user.id) && validId(user.sessionId) &&
  Number.isSafeInteger(user.authVersion) && user.authVersion>=0;}
async function fetchDsrExport({pool,user,requestId,capabilityRead,accountLocks,open=openExport}) {
  if(!actorOk(user))throw new DsrExportError(401,'Authentication required');
  if(!validId(requestId))throw new DsrExportError(400,'Invalid request ID');
  // Imported lazily so offline model tests never claim to verify installed SQL.
  capabilityRead=capabilityRead||require('./readCapability').signedRead;
  accountLocks=accountLocks||require('./accountScopedCoordination').acquireAccountScopedLocks;
  let client,begun=false,commitAttempted=false,committed=false,failure=null;
  try{
    client=await pool.connect();
    await client.query('BEGIN');begun=true;
    await client.query("SET LOCAL lock_timeout = '3s'");
    await accountLocks(client,[user.id]);
    const a=await client.query(
      `SELECT id,status,auth_version,email_verified_at FROM public.accounts
       WHERE id=$1 FOR SHARE`,[user.id]);
    const account=a.rows?.[0];
    if(a.rowCount!==1 || !account || !['active','restricted'].includes(account.status) ||
       account.auth_version!==user.authVersion || !account.email_verified_at)
      throw new DsrExportError(403,'Account authorization unavailable');
    const cap=await capabilityRead(client,{user,operation:'account'});
    if(cap?.outcome!=='ok'||cap.account?.auth_version!==user.authVersion||
       !['active','restricted'].includes(cap.account.status)||!cap.account.email_verified_at)
      throw new DsrExportError(403,'Session no longer valid');
    // Round 6: lock only the request row. Row locks need UPDATE privilege and the web role is
    // deliberately read-only on artifacts (FOR SHARE OF d,a failed with 42501 in PG18). Artifact
    // expiry is re-verified below before the transaction ends; purge removes only expired
    // ciphertext; the account row FOR SHARE above blocks erasure of the owner meanwhile.
    const result=await client.query(
      `SELECT d.id,d.account_id,d.status,d.request_type,d.processed_at,
              a.encrypted_payload,a.nonce,a.auth_tag,a.plaintext_bytes,a.plaintext_sha256
       FROM public.basubasa_data_subject_requests d
       JOIN public.basubasa_dsr_export_artifacts a
         ON a.request_id=d.id AND a.account_id=d.account_id
       WHERE d.id=$1 AND d.account_id=$2 AND d.status='completed'
         AND d.request_type IN ('access','portability')
         AND d.processed_at > clock_timestamp() - INTERVAL '7 days'
         AND a.created_at <= d.processed_at
         AND a.expires_at > clock_timestamp()
       FOR SHARE OF d`,[requestId,user.id]);
    if(result.rowCount!==1||!result.rows?.[0])
      throw new DsrExportError(409,'Export unavailable or expired');
    const plaintext=open({requestId,accountId:user.id,artifact:result.rows[0]});
    // Recheck after any target-lock waits; account row lock coordinates revocations.
    const finalCap=await capabilityRead(client,{user,operation:'account'});
    if(finalCap?.outcome!=='ok'||finalCap.account?.auth_version!==user.authVersion||
      !['active','restricted'].includes(finalCap.account.status)||!finalCap.account.email_verified_at)
      throw new DsrExportError(403,'Session no longer valid');
    // The initial artifact read can become stale while final session validation waits.
    // clock_timestamp() is wall time, unlike transaction-scoped now()/CURRENT_TIMESTAMP.
    const stillLive=await client.query(
      `SELECT 1 FROM public.basubasa_dsr_export_artifacts
       WHERE request_id=$1 AND account_id=$2
         AND expires_at > clock_timestamp()`,[requestId,user.id]);
    if(stillLive.rowCount!==1)
      throw new DsrExportError(409,'Export unavailable or expired');
    commitAttempted=true;
    await client.query('COMMIT');committed=true;
    return plaintext;
  }catch(e){failure=e;throw e;}
  finally{
    if(client){
      if(begun&&!committed&&!commitAttempted){
        try{await client.query('ROLLBACK');}catch(_e){/*connection discarded*/}
      }
      try{client.release(failure||undefined);}catch(_e){/*preserve original*/}
    }
  }
}
module.exports={fetchDsrExport,DsrExportError};
