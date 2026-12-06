'use strict';
// Schema-bound extension of the existing scoped gateway, not a complete export.
// expectedCatalogBytes and its pin are trusted worker configuration, never HTTP inputs.
const crypto=require('node:crypto');
const {CATALOG_SQL,verifySchemaCatalog}=require('./dsrSchemaCatalog');
const {validateDatasets,READER_LOGIN}=require('./dsrSnapshotTicketedReaderStage5b');
const {SNAPSHOT_SCHEMA}=require('./dsrAccountSnapshotV1');
const {validId,MAX_EXPORT_BYTES}=require('./dsrExportEnvelope');
async function readCatalogBoundScopedDsr({pool,requestId,accountId,ticket,expectedCatalogBytes,expectedCatalogSha256}={}){
  if(!pool||typeof pool.connect!=='function'||!validId(requestId)||!validId(accountId)||
    !Buffer.isBuffer(ticket)||ticket.length!==32||!Buffer.isBuffer(expectedCatalogBytes)||
    !/^[a-f0-9]{64}$/.test(expectedCatalogSha256||'')||
    crypto.createHash('sha256').update(expectedCatalogBytes).digest('hex')!==expectedCatalogSha256)
    throw new Error('DSR invalid catalog-bound request');
  const expected=JSON.parse(expectedCatalogBytes.toString('utf8'));
  verifySchemaCatalog(expected,expected);
  let client,begun=false,commitAttempted=false,committed=false,failure;
  try{
    client=await pool.connect();
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ');begun=true;
    await client.query("SET LOCAL lock_timeout='3s'");
    await client.query("SET LOCAL statement_timeout='30s'");
    const role=await client.query('SELECT current_user AS current_role, session_user AS login_role');
    if(role.rowCount!==1||role.rows[0]?.current_role!==READER_LOGIN||role.rows[0]?.login_role!==READER_LOGIN)
      throw new Error('Dedicated DSR reader login required');
    const before=await client.query(CATALOG_SQL);
    if(before.rowCount!==1)throw new Error('DSR catalog unavailable');
    const catalogSha256=verifySchemaCatalog(expected,before.rows[0]?.catalog);
    const result=await client.query('SELECT public.basubasa_dsr_read_scoped_snapshot($1::uuid,$2::uuid,$3::bytea) AS snapshot',[requestId,accountId,ticket]);
    const data=result.rows?.[0]?.snapshot;
    if(result.rowCount!==1||!data||data.requestId?.toLowerCase()!==requestId.toLowerCase()||
      data.accountId?.toLowerCase()!==accountId.toLowerCase()||data.coverage!=='scoped_core_only_not_full')
      throw new Error('DSR gateway binding mismatch');
    const manifest=validateDatasets(data.datasets,accountId);
    // Queries lock referenced relations until COMMIT. Recheck visible catalog;
    // this does not attest DDL serialization for tables absent from the scope.
    const after=await client.query(CATALOG_SQL);
    if(after.rowCount!==1)throw new Error('DSR catalog unavailable');
    verifySchemaCatalog(expected,after.rows[0]?.catalog);
    const snapshot={schema:SNAPSHOT_SCHEMA,requestId,accountId,coverage:data.coverage,catalogSha256,manifest,datasets:data.datasets};
    const plaintext=Buffer.from(JSON.stringify(snapshot));
    if(plaintext.length>MAX_EXPORT_BYTES)throw new Error('DSR snapshot exceeds encrypted artifact limit');
    commitAttempted=true;await client.query('COMMIT');committed=true;
    return {snapshot,plaintext,scopeComplete:false,ready:false};
  }catch(error){failure=error;throw error;}
  finally{
    if(client){
      if(begun&&!committed&&!commitAttempted)try{await client.query('ROLLBACK');}catch(error){failure=failure||error;}
      try{client.release(failure||undefined);}catch(_){}
    }
  }
}
module.exports={readCatalogBoundScopedDsr};
