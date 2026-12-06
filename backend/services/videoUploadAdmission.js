'use strict';
// Internal preflight for the inactive worker composition. Input MUST be the
// server's JWT-verified principal, never an HTTP body. This snapshot read is
// not a transaction authorization lock; attachment still needs its DB guard.
const {signedRead}=require('./readCapability');
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function denied(){
  const error=new Error('Video upload authorization unavailable');
  error.code='VIDEO_UPLOAD_AUTHORIZATION_DENIED';
  return error;
}
function snapshotPrincipal(actor,kind){
  if(!['reel','story'].includes(kind) || !actor ||
      typeof actor.id!=='string' || !UUID.test(actor.id) ||
      typeof actor.sessionId!=='string' || !UUID.test(actor.sessionId) ||
      !Number.isSafeInteger(actor.authVersion) || actor.authVersion<0 ||
      actor.authVersion>2147483647 ||
      !['normal','anonymous'].includes(actor.accountType) ||
      (kind==='story' && actor.accountType!=='normal')) throw denied();
  return Object.freeze({id:actor.id.toLowerCase(),sessionId:actor.sessionId.toLowerCase(),
    authVersion:actor.authVersion,accountType:actor.accountType});
}
async function admitVideoUpload(db,actor,kind,readAccount=signedRead){
  const principal=snapshotPrincipal(actor,kind);
  // Actual query/permission failures propagate. Never reinterpret an outage
  // as a malformed user record or fall back to trusting the supplied actor.
  const result=await readAccount(db,{user:principal,operation:'account'});
  const account=result?.account;
  if(result?.outcome!=='ok' || !account || account.status!=='active' ||
      account.account_type!==principal.accountType ||
      account.auth_version!==principal.authVersion ||
      account.deactivated_at!=null || account.deletion_requested_at!=null ||
      (typeof account.email_verified_at!=='string' && !(account.email_verified_at instanceof Date))) throw denied();
  if(!Number.isFinite(new Date(account.email_verified_at).getTime())) throw denied();
  if(account.suspended_until!==null && account.suspended_until!==undefined){
    if(typeof account.suspended_until!=='string' && !(account.suspended_until instanceof Date)) throw denied();
    const expiry=new Date(account.suspended_until).getTime();
    if(!Number.isFinite(expiry) || expiry>Date.now()) throw denied();
  }
  return principal;
}
module.exports={admitVideoUpload,snapshotPrincipal};
