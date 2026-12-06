'use strict';
// SEC-06 review candidate. AuthN middleware is necessary, not sufficient:
// session, account and admin role must be rechecked INSIDE each mutation txn.
const {acquireAccountScopedLocks}=require('./accountScopedCoordination');
const {signedRead}=require('./readCapability');
const {lockAdminSession}=require('./adminMutationAuthorization');
const {openExport}=require('./dsrExportEnvelope');
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
class DsrActionError extends Error {
  constructor(status,message){super(message);this.name='DsrActionError';this.status=status;}
}
function actorOk(user){return user&&typeof user.id==='string'&&UUID.test(user.id)&&
  typeof user.sessionId==='string'&&UUID.test(user.sessionId)&&
  Number.isSafeInteger(user.authVersion)&&user.authVersion>=0;}
async function processDsrAdminMutation({pool,user,requestId,action,note,exportReference,
  capabilityRead=signedRead,accountLocks=acquireAccountScopedLocks,openArtifact=openExport}){
  if(!actorOk(user))throw new DsrActionError(401,'Authentication required');
  if(!UUID.test(requestId)||!['process','complete','deny'].includes(action))
    throw new DsrActionError(400,'Invalid request');
  if(exportReference!==undefined&&exportReference!==null)
    throw new DsrActionError(400,'External export references are not accepted');
  if(action==='deny'&&(typeof note!=='string'||note.trim().length<10||note.length>2000))
    throw new DsrActionError(400,'A detailed denial reason is required');
  let client,begun=false,commitAttempted=false,committed=false,failure=null;
  try {
    client=await pool.connect();
    await client.query('BEGIN');begun=true;
    await client.query("SET LOCAL lock_timeout = '3s'");
    // Shared account lock is an ordering aid, not proof of authorization.
    await accountLocks(client,[user.id]);
    const account=await client.query(
      `SELECT id,role,status,auth_version,email_verified_at
       FROM public.accounts WHERE id=$1 FOR UPDATE`,[user.id]);
    if(account.rowCount!==1||!account.rows[0])throw new DsrActionError(403,'Administrator authorization unavailable');
    const a=account.rows[0];
    if(a.role!=='admin'||a.status!=='active'||a.auth_version!==user.authVersion||!a.email_verified_at)
      throw new DsrActionError(403,'Administrator authorization unavailable');
    await lockAdminSession(client,user);
    const revalidate=async()=>{
    const cap=await capabilityRead(client,{user,operation:'account'});
    if(cap?.outcome!=='ok'||!cap.account||cap.account.auth_version!==user.authVersion||
       cap.account.status!=='active'||!cap.account.email_verified_at)
      throw new DsrActionError(403,'Administrator session no longer valid');
    };
    await revalidate();
    // Authorization above runs after account lock and immediately before DSR lock.
    const r=await client.query(
      `SELECT id,account_id,request_type,status FROM public.basubasa_data_subject_requests WHERE id=$1 FOR UPDATE`,[requestId]);
    if(!r.rowCount)throw new DsrActionError(404,'Request not found');
    await revalidate();
    const dsr=r.rows[0];
    if((action==='process'&&dsr.status!=='pending')||
       (action!=='process'&&!['pending','processing'].includes(dsr.status)))
      throw new DsrActionError(409,action==='process'?'Request not pending':'Request cannot be finalized');
    if(action==='process'){
      await client.query(`UPDATE public.basubasa_data_subject_requests
        SET status='processing',updated_at=clock_timestamp() WHERE id=$1`,[dsr.id]);
    }else if(action==='complete'){
      // Access/portability cannot be marked completed merely by typing a
      // reference. A ready artifact must be owned by the request account and
      // bounded by an actual seven-day expiry. No user-supplied storage path.
      if(['access','portability'].includes(dsr.request_type)){
        // Round 7: no row lock on the artifact (the web role is read-only there; FOR SHARE failed
        // with 42501 in PG18). The request row is held FOR UPDATE above, which is the same lock the
        // trusted writer takes before staging; purge removes only expired ciphertext (download then 409).
        const artifact=await client.query(
          `SELECT a.request_id,a.encrypted_payload,a.nonce,a.auth_tag,
                  a.plaintext_bytes,a.plaintext_sha256
           FROM public.basubasa_dsr_export_artifacts a
           WHERE a.request_id=$1 AND a.account_id=$2
             AND a.expires_at > clock_timestamp()`,[dsr.id,dsr.account_id]);
        if(artifact.rowCount!==1 || !artifact.rows?.[0])
          throw new DsrActionError(409,'Verified export artifact required');
        // Verify the authenticated ciphertext and per-account/request digest
        // before completion, not just the existence of an arbitrary DB row.
        // Never retain decrypted private export bytes in an administrator
        // request. Verification does not require returning those bytes.
        let plaintext;
        try {
          plaintext=openArtifact({requestId:dsr.id,accountId:dsr.account_id,artifact:artifact.rows[0]});
          if(!Buffer.isBuffer(plaintext))throw new Error('Invalid decrypted artifact');
        }catch (_e) { throw new DsrActionError(409,'Verified export artifact required'); }
        finally { if(Buffer.isBuffer(plaintext))plaintext.fill(0); }
      }
      await client.query(`UPDATE public.basubasa_data_subject_requests
        SET status='completed',processed_at=clock_timestamp(),processed_by_account_id=$2,
        export_reference=NULL,updated_at=clock_timestamp() WHERE id=$1`,
        [dsr.id,user.id]);
    }else{
      await client.query(`UPDATE public.basubasa_data_subject_requests
        SET status='denied',decision_note=$2,processed_at=clock_timestamp(),
        processed_by_account_id=$3,updated_at=clock_timestamp() WHERE id=$1`,
        [dsr.id,note.trim(),user.id]);
    }
    // No automatic retry: COMMIT acknowledgment may be lost after durable commit.
    await revalidate();
    commitAttempted=true;
    await client.query('COMMIT');committed=true;
    return {requestId:dsr.id,status:action==='process'?'processing':action==='complete'?'completed':'denied'};
  }catch(err){failure=err;throw err;}
  finally{
    if(client){
      if(begun&&!committed&&!commitAttempted){
        try{await client.query('ROLLBACK');}catch(rollbackError){
          // Original failure retains priority; discard connection regardless.
          if(!failure)failure=rollbackError;
        }
      }
      // On ALL errors discard the connection; never return a failed transaction
      // to the pool, particularly after COMMIT uncertainty.
      try{client.release(failure||undefined);}catch(_releaseError){/*do not mask original*/}
    }
  }
}
module.exports={processDsrAdminMutation,DsrActionError};
