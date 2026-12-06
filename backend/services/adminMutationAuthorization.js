'use strict';
// SEC-06: fail closed on a stale middleware authorization before any admin write.
// Lock the session itself so revocation cannot bypass account coordination.
const {acquireAccountScopedLocks}=require('./accountScopedCoordination');
const {signedRead}=require('./readCapability');
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
class AdminMutationAuthorizationError extends Error {
  constructor(status,message){super(message);this.name='AdminMutationAuthorizationError';this.status=status;}
}
function validActor(user){return !!user&&typeof user.id==='string'&&UUID.test(user.id)&&
  typeof user.sessionId==='string'&&UUID.test(user.sessionId)&&
  Number.isSafeInteger(user.authVersion)&&user.authVersion>=0;}
async function lockAdminSession(client,user){
  // The narrow SECURITY DEFINER helper takes the shared row lock. The runtime
  // must have EXECUTE on it, not direct SELECT/UPDATE on public.sessions.
  const r=await client.query(
    `/* SEC06_SESSION_FENCE */ SELECT id FROM public.basubasa_lock_session_for_share($1::uuid,$2::uuid)`,
    [user.sessionId,user.id]);
  if(r.rowCount!==1)throw new AdminMutationAuthorizationError(403,'Administrator session no longer valid');
}
async function runAuthorizedAdminMutation({pool,user,work,accountLocks=acquireAccountScopedLocks,capabilityRead=signedRead}){
  if(!validActor(user))throw new AdminMutationAuthorizationError(401,'Authentication required');
  if(!pool||typeof pool.connect!=='function'||typeof work!=='function')throw new TypeError('Invalid admin mutation');
  let client,begun=false,commitAttempted=false,committed=false,failure=null;
  try {
    client=await pool.connect();
    await client.query('BEGIN');begun=true;
    await client.query("SET LOCAL lock_timeout = '3s'");
    await accountLocks(client,[user.id]);
    const r=await client.query(`SELECT id,role,status,auth_version,email_verified_at
       FROM public.accounts WHERE id=$1 FOR UPDATE`,[user.id]);
    const a=r.rowCount===1?r.rows[0]:null;
    if(!a||a.role!=='admin'||a.status!=='active'||a.auth_version!==user.authVersion||!a.email_verified_at)
      throw new AdminMutationAuthorizationError(403,'Administrator authorization unavailable');
    await lockAdminSession(client,user);
    const revalidate=async()=>{
    const cap=await capabilityRead(client,{user,operation:'account'});
    if(cap?.outcome!=='ok'||!cap.account||cap.account.auth_version!==user.authVersion||
       cap.account.status!=='active'||!cap.account.email_verified_at)
      throw new AdminMutationAuthorizationError(403,'Administrator session no longer valid');
    };
    await revalidate();
    // The caller may lock and change its target only after both rechecks.
    const result=await work(client,user.id,revalidate);
    // Wall-clock expiry can pass while waiting for a target lock. Never commit
    // work authorized only by the earlier snapshot. Account lock remains held.
    await revalidate();
    commitAttempted=true;
    await client.query('COMMIT');committed=true;
    return result;
  }catch(err){failure=err;throw err;}
  finally{
    if(client){
      if(begun&&!committed&&!commitAttempted){
        try{await client.query('ROLLBACK');}catch(rollbackError){if(!failure)failure=rollbackError;}
      }
      // On error, including lost COMMIT acknowledgement, discard the client.
      try{client.release(failure||undefined);}catch(_releaseError){/* primary result/error wins */}
    }
  }
}
module.exports={runAuthorizedAdminMutation,lockAdminSession,AdminMutationAuthorizationError};
