'use strict';
// INACTIVE INTERNAL DSR multipart retrieval verifier. No public HTTP path,
// download buffer, production grant, release switch, or full-export attestation.
// Requires a separately reviewed one-use Stage 5B ticket and lab-only gateway.
const {validId} = require('./dsrExportEnvelope');
const {openScopedMultipartPreview, VERSION, MAX_PARTS} = require('./dsrScopedEncryptedMultipartPreview');
const READER_LOGIN = 'basubasa_dsr_export_reader';
const MAX_CIPHERTEXT = 32 * 1024 * 1024;
class DsrMultipartAuthenticatedReadError extends Error {
  constructor(message) { super(message); this.name='DsrMultipartAuthenticatedReadError'; }
}
function fail(message) { throw new DsrMultipartAuthenticatedReadError(message); }
function idEqual(a,b) { return typeof a==='string' && typeof b==='string' && a.toLowerCase()===b.toLowerCase(); }
function authorized(outcome,user) {
  return outcome?.outcome==='ok' && outcome.account?.auth_version===user.authVersion &&
    ['active','restricted'].includes(outcome.account.status) && !!outcome.account.email_verified_at;
}
function assemble(rows,requestId,accountId) {
  if(!Array.isArray(rows) || rows.length<1 || rows.length>MAX_PARTS) fail('Invalid encrypted DSR gateway rows');
  const first=rows[0];
  if(!first || !idEqual(first.request_id,requestId) || !idEqual(first.account_id,accountId) ||
     first.format_version!==VERSION || first.preview_only!==true ||
     first.scope_complete!==false || first.export_ready!==false ||
     !Number.isInteger(first.part_count) || first.part_count!==rows.length ||
     !Buffer.isBuffer(first.encrypted_manifest) || !Buffer.isBuffer(first.manifest_nonce) ||
     !Buffer.isBuffer(first.manifest_auth_tag)) fail('Unapproved or invalid multipart manifest');
  const pkg={version:VERSION,requestId,accountId,previewOnly:true,scopeComplete:false,ready:false,
    manifest:{ciphertext:first.encrypted_manifest,nonce:first.manifest_nonce,authTag:first.manifest_auth_tag},parts:[]};
  let total=0;
  for(let i=0;i<rows.length;i++) {
    const r=rows[i];
    if(!r || !idEqual(r.request_id,requestId) || !idEqual(r.account_id,accountId) ||
       r.format_version!==first.format_version || r.preview_only!==true ||
       r.scope_complete!==false || r.export_ready!==false || r.part_count!==first.part_count ||
       r.part_index!==i || typeof r.part_category!=='string' ||
       !Buffer.isBuffer(r.encrypted_payload) || r.encrypted_payload.length<1 ||
       r.encrypted_payload.length>1048576 || !Buffer.isBuffer(r.part_nonce) ||
       !Buffer.isBuffer(r.part_auth_tag) || r.part_nonce.length!==12 || r.part_auth_tag.length!==16)
      fail('Multipart order, binding or ciphertext invalid');
    total+=r.encrypted_payload.length;
    if(total>MAX_CIPHERTEXT) fail('Multipart encrypted data exceeds bound');
    pkg.parts.push({index:i,category:r.part_category,ciphertext:r.encrypted_payload,
      nonce:r.part_nonce,authTag:r.part_auth_tag});
  }
  return pkg;
}
async function verifyAuthenticatedMultipartCandidate({pool,user,requestId,ticket,key,capabilityRead}={}) {
  if(!pool || typeof pool.connect!=='function' || !user || !validId(user.id) ||
     !validId(user.sessionId) || !Number.isSafeInteger(user.authVersion) || user.authVersion<0 ||
     !validId(requestId) || !Buffer.isBuffer(ticket) || ticket.length!==32 ||
     typeof key!=='string' || !/^[0-9a-f]{64}$/i.test(key))
    fail('Invalid authenticated multipart request');
  const cap=capabilityRead || require('./readCapability').signedRead;
  let client,begun=false,commitAttempted=false,committed=false,failure=null;
  try {
    client=await pool.connect();
    await client.query('BEGIN'); begun=true;
    await client.query("SET LOCAL lock_timeout = '3s'");
    await client.query("SET LOCAL statement_timeout = '30s'");
    await client.query("SET LOCAL transaction_timeout = '90s'");
    const identity=await client.query('SELECT current_user AS current_role, session_user AS login_role');
    if(identity.rowCount!==1 || identity.rows?.[0]?.current_role!==READER_LOGIN ||
       identity.rows?.[0]?.login_role!==READER_LOGIN) fail('Restricted DSR reader login required');
    if(!authorized(await cap(client,{user,operation:'account'}),user)) fail('Session authorization failed');
    // Serialize against session revocation and account erasure before
    // reading encrypted parts. Hold locks through COMMIT/ROLLBACK.
    const held = await client.query(
      'SELECT public.basubasa_dsr_multipart_candidate_lock_session($1::uuid,$2::uuid,$3::integer) AS held',
      [user.id, user.sessionId, user.authVersion]
    );
    if (held.rowCount !== 1 || held.rows?.[0]?.held !== true) {
      fail('Session lock denied');
    }
    const r=await client.query(
      'SELECT * FROM public.basubasa_dsr_multipart_candidate_read($1::uuid,$2::uuid,$3::bytea)',
      [requestId,user.id,ticket]);
    if(r.rowCount!==r.rows?.length) fail('Malformed restricted reader response');
    const pkg=assemble(r.rows,requestId,user.id);
    let opened;
    try {
      opened=openScopedMultipartPreview({package:pkg,requestId,accountId:user.id,key});
      if(opened.ready!==false || opened.scopeComplete!==false || opened.previewOnly!==true ||
          opened.parts.length!==pkg.parts.length) fail('Multipart is not a scoped preview');
    } catch (_) { fail('Encrypted multipart authentication failed'); }
    finally { for(const part of opened?.parts||[]) part.plaintext?.fill(0); }
    // Revalidate AFTER ciphertext authentication, then use DB wall-clock time.
    if(!authorized(await cap(client,{user,operation:'account'}),user)) fail('Session revoked during retrieval');
    const live=await client.query(
      'SELECT public.basubasa_dsr_multipart_candidate_final_live($1::uuid,$2::uuid) AS live',
      [requestId,user.id]);
    if(live.rowCount!==1 || live.rows?.[0]?.live!==true) fail('Multipart expired or withdrawn');
    commitAttempted=true;
    await client.query('COMMIT'); committed=true;
    // Intentionally NEVER returns plaintext: these are incomplete 24-category previews.
    return {verified:true,accountId:user.id,requestId,partCount:pkg.parts.length,
      previewOnly:true,scopeComplete:false,ready:false,downloadApproved:false};
  } catch(error) { failure=error; throw error; }
  finally {
    ticket.fill(0); // consumes caller's short-lived secret in all paths
    if(client){
      if(begun && !commitAttempted && !committed) {
        try{await client.query('ROLLBACK');}catch(rb){if(!failure)failure=rb;}
      }
      try{client.release(failure||undefined);}catch(_){}
    }
  }
}
module.exports={verifyAuthenticatedMultipartCandidate,DsrMultipartAuthenticatedReadError,READER_LOGIN};
