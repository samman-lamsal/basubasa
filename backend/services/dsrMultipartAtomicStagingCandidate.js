'use strict';
// INACTIVE, REVIEW-ONLY DSR multipart staging candidate. Never handles HTTP,
// grants permissions, publishes exports, or invokes the Stage 4 trusted writer.
// The SQL gateway is a separate, uninstalled review proposal.
const {validId} = require('./dsrExportEnvelope');
const {openScopedMultipartPreview, MAX_PARTS, VERSION} = require('./dsrScopedEncryptedMultipartPreview');
const WORKER_LOGIN = 'basubasa_dsr_multipart_candidate_writer';
const MAX_CIPHERTEXT_BYTES = 32 * 1024 * 1024;
class DsrMultipartStageError extends Error {
  constructor(message) { super(message); this.name='DsrMultipartStageError'; }
}
function sameId(a,b) { return typeof a==='string' && a.toLowerCase()===b.toLowerCase(); }
function checkResult(result, id) {
  if (result?.rowCount!==1 || !sameId(result.rows?.[0]?.accepted,id))
    throw new DsrMultipartStageError('Restricted DSR staging gateway result invalid');
}
async function stageScopedMultipartCandidate({pool, package:pkg, requestId, accountId, key}={}) {
  if (!pool || typeof pool.connect!=='function' || !validId(requestId) || !validId(accountId) ||
      !pkg || pkg.version!==VERSION || !sameId(pkg.requestId,requestId) ||
      !sameId(pkg.accountId,accountId) || pkg.previewOnly!==true ||
      pkg.scopeComplete!==false || pkg.ready!==false ||
      !Array.isArray(pkg.parts) || pkg.parts.length<1 || pkg.parts.length>MAX_PARTS ||
      typeof key!=='string' || !/^[0-9a-f]{64}$/i.test(key))
    throw new DsrMultipartStageError('Invalid review-only multipart staging input');
  // Verify ALL AES-GCM AAD bindings, part ordering, row hashes, and manifest
  // completeness *before* a database transaction. This is still a SCOPED PREVIEW.
  let verified;
  try { verified=openScopedMultipartPreview({package:pkg,requestId,accountId,key}); }
  catch (_) { throw new DsrMultipartStageError('Encrypted multipart integrity verification failed'); }
  if (verified.ready!==false || verified.scopeComplete!==false || verified.previewOnly!==true ||
      verified.parts.length!==pkg.parts.length) {
    for (const part of verified.parts||[]) part.plaintext?.fill(0);
    throw new DsrMultipartStageError('Full export authorization unavailable');
  }
  // The database receives ciphertext only. Limit the lifetime of decrypted buffers.
  for (const part of verified.parts) part.plaintext.fill(0);
  verified=null;
  let ciphertextBytes=0;
  for(const part of pkg.parts) {
    if (!Buffer.isBuffer(part.ciphertext) || part.ciphertext.length>1048576)
      throw new DsrMultipartStageError('Invalid multipart encrypted part size');
    ciphertextBytes+=part.ciphertext.length;
  }
  if(ciphertextBytes>MAX_CIPHERTEXT_BYTES)
    throw new DsrMultipartStageError('Multipart aggregate ciphertext limit exceeded');
  let client,begun=false,commitAttempted=false,committed=false,failure=null;
  try {
    client=await pool.connect();
    await client.query('BEGIN');begun=true;
    await client.query("SET LOCAL lock_timeout = '3s'");
    await client.query("SET LOCAL statement_timeout = '30s'");
    await client.query("SET LOCAL transaction_timeout = '120s'");
    const ident=await client.query('SELECT current_user AS current_role, session_user AS login_role');
    if(ident.rowCount!==1 || ident.rows?.[0]?.current_role!==WORKER_LOGIN ||
        ident.rows?.[0]?.login_role!==WORKER_LOGIN)
      throw new DsrMultipartStageError('Dedicated multipart candidate writer login required');
    checkResult(await client.query(
      'SELECT public.basubasa_dsr_multipart_candidate_begin($1::uuid,$2::uuid,$3::text,$4::bytea,$5::bytea,$6::bytea,$7::integer) AS accepted',
      [requestId,accountId,pkg.version,pkg.manifest.ciphertext,pkg.manifest.nonce,
        pkg.manifest.authTag,pkg.parts.length]),requestId);
    for(const part of pkg.parts) {
      checkResult(await client.query(
        'SELECT public.basubasa_dsr_multipart_candidate_add_part($1::uuid,$2::uuid,$3::integer,$4::text,$5::bytea,$6::bytea,$7::bytea) AS accepted',
        [requestId,accountId,part.index,part.category,part.ciphertext,part.nonce,part.authTag]),requestId);
    }
    checkResult(await client.query(
      'SELECT public.basubasa_dsr_multipart_candidate_finish($1::uuid,$2::uuid) AS accepted',
      [requestId,accountId]),requestId);
    commitAttempted=true;
    await client.query('COMMIT');committed=true;
    return {staged:true,requestId,accountId,previewOnly:true,ready:false,partCount:pkg.parts.length};
  } catch(err) {failure=err;throw err;}
  finally {
    if(client){
      if(begun&&!commitAttempted&&!committed){
        try{await client.query('ROLLBACK');}catch(rb){if(!failure)failure=rb;}
      }
      // Unknown COMMIT outcome: never retry here; discard the connection.
      try{client.release(failure||undefined);}catch(_){}
    }
  }
}
// Internal orchestration only. No HTTP route, scheduler or release activation.
// Separate role-bound transactions deliberately retain their own uncertain-COMMIT
// handling. Never replay automatically; a staged preview has the existing 24h TTL.
async function prepareAuthenticatedMultipartPreview({authorityPool,readerPool,writerPool,user,requestId,key}={}){
  if(!user || !validId(user.id) || !validId(user.sessionId) ||
     !Number.isSafeInteger(user.authVersion) || user.authVersion<0 || !validId(requestId) ||
     typeof key!=='string' || !/^[0-9a-f]{64}$/i.test(key) ||
     [authorityPool,readerPool,writerPool].some(p=>!p || typeof p.connect!=='function'))
    throw new DsrMultipartStageError('Invalid authenticated multipart workflow');
  const {issueScopedDsrReadTicket}=require('./dsrReadTicketIssuerStage5b');
  const {collectTicketedPagedPreview}=require('./dsrScopedTicketedPagedPreview');
  const {sealScopedMultipartPreview}=require('./dsrScopedEncryptedMultipartPreview');
  const {verifyAuthenticatedMultipartCandidate}=require('./dsrMultipartAuthenticatedReadCandidate');
  let collectionTicket,retrievalTicket,preview;
  try{
    collectionTicket=(await issueScopedDsrReadTicket({pool:authorityPool,requestId,accountId:user.id})).ticket;
    preview=await collectTicketedPagedPreview({pool:readerPool,requestId,accountId:user.id,ticket:collectionTicket,user});
    let pkg;
    try{pkg=sealScopedMultipartPreview({preview,key});}
    finally{for(const part of preview.parts)part.plaintext.fill(0);}
    await stageScopedMultipartCandidate({pool:writerPool,package:pkg,requestId,accountId:user.id,key});
    retrievalTicket=(await issueScopedDsrReadTicket({pool:authorityPool,requestId,accountId:user.id})).ticket;
    const verification=await verifyAuthenticatedMultipartCandidate({pool:readerPool,user,requestId,ticket:retrievalTicket,key});
    const hash=b=>require('node:crypto').createHash('sha256').update(b).digest('hex');
    return {...verification,coverage:'scoped_core_only_not_full',
      categoryCounts:Object.fromEntries(Object.entries(preview.manifest).map(([name,v])=>[name,v.rows])),
      encryptedManifestSha256:hash(pkg.manifest.ciphertext),
      encryptedPartSha256:pkg.parts.map(p=>hash(p.ciphertext))};
  }finally{
    collectionTicket?.fill(0);retrievalTicket?.fill(0);
    for(const part of preview?.parts||[])part.plaintext.fill(0);
  }
}
module.exports={stageScopedMultipartCandidate,prepareAuthenticatedMultipartPreview,DsrMultipartStageError,WORKER_LOGIN};
