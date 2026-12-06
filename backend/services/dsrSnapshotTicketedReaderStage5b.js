'use strict';
// Inactive until separately reviewed PG18 gateway/grants and trusted ticket delivery.
// This is a scoped, NON-COMPLETE export. NEVER use it as Stage 4 ready:true evidence.
const crypto=require('node:crypto');
const {validId,MAX_EXPORT_BYTES}=require('./dsrExportEnvelope');
const {CATEGORY_PLAN,MAX_ROWS,SNAPSHOT_SCHEMA}=require('./dsrAccountSnapshotV1');
const READER_LOGIN='basubasa_dsr_export_reader';
class ScopedReadError extends Error { constructor(message){super(message);this.name='ScopedReadError';} }
const extraOwner={
  profile:'account_id',following:'follower_account_id',follow_requests_sent:'requester_account_id',
  blocked_accounts:'blocker_account_id',received_notifications:'recipient_account_id',
  uploaded_media:'owner_account_id',story_views_made:'viewer_account_id',
  user_reports:'reporter_account_id',illegal_reports_submitted:'reporter_account_id',
};
function ownerField(category){return category==='account'?'id':(extraOwner[category]||'account_id');}
function validateDatasets(datasets,accountId){
  if(!datasets || typeof datasets!=='object' || Array.isArray(datasets))throw new ScopedReadError('DSR snapshot invalid');
  const planNames=Object.keys(CATEGORY_PLAN);
  if(Object.keys(datasets).length!==planNames.length || Object.keys(datasets).some(n=>!CATEGORY_PLAN[n]))
    throw new ScopedReadError('DSR scope mismatch');
  const manifest={};
  for(const name of planNames){
    const rows=datasets[name]; const plan=CATEGORY_PLAN[name];
    if(!Array.isArray(rows)||rows.length>MAX_ROWS)throw new ScopedReadError('DSR row limit exceeded');
    for(const row of rows){
      if(!row||typeof row!=='object'||Array.isArray(row)||Object.keys(row).length!==plan.columns.length||
         Object.keys(row).some(c=>!plan.columns.includes(c)))throw new ScopedReadError('DSR projection invalid');
      if(name!=='highlight_items'){
        const owner=row[ownerField(name)];
        if(typeof owner!=='string'||owner.toLowerCase()!==accountId.toLowerCase())
          throw new ScopedReadError('DSR cross-account row rejected');
      }
    }
    manifest[name]={table:plan.table,rows:rows.length,
      sha256:crypto.createHash('sha256').update(JSON.stringify(rows)).digest('hex')};
  }
  if(datasets.account.length!==1)throw new ScopedReadError('DSR account row unavailable');
  // This relation has no account_id column. SQL must join it to owned highlights;
  // independently cross-check the returned highlight IDs as defense in depth.
  const owned=new Set(datasets.highlights.map(h=>String(h.id).toLowerCase()));
  for(const row of datasets.highlight_items){
    if(typeof row.highlight_id!=='string'||!owned.has(row.highlight_id.toLowerCase()))
      throw new ScopedReadError('DSR highlight item ownership unverified');
  }
  return manifest;
}
function release(client,err){try{client.release(err||undefined)}catch(_){}}
async function readScopedDsrWithTicket({pool,requestId,accountId,ticket}={}){
  if(!pool || typeof pool.connect!=='function'||!validId(requestId)||!validId(accountId)||
      !Buffer.isBuffer(ticket)||ticket.length!==32)throw new ScopedReadError('Invalid scoped DSR ticket');
  let client,begun=false,commitAttempted=false,committed=false,failure=null;
  try{
    client=await pool.connect();
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ');begun=true;
    await client.query("SET LOCAL lock_timeout = '3s'");
    await client.query("SET LOCAL statement_timeout = '30s'");
    const identity=await client.query('SELECT current_user AS current_role, session_user AS login_role');
    if(identity.rowCount!==1 || identity.rows?.[0]?.current_role!==READER_LOGIN ||
       identity.rows?.[0]?.login_role!==READER_LOGIN)throw new ScopedReadError('Dedicated DSR reader login required');
    const r=await client.query('SELECT public.basubasa_dsr_read_scoped_snapshot($1::uuid,$2::uuid,$3::bytea) AS snapshot',
      [requestId,accountId,ticket]);
    if(r.rowCount!==1 || !r.rows?.[0])throw new ScopedReadError('DSR gateway result unavailable');
    const data=r.rows[0].snapshot;
    if(!data||typeof data!=='object'||Array.isArray(data)||
       data.requestId?.toLowerCase()!==requestId.toLowerCase()||
       data.accountId?.toLowerCase()!==accountId.toLowerCase()||
       data.coverage!=='scoped_core_only_not_full')throw new ScopedReadError('DSR gateway binding mismatch');
    const manifest=validateDatasets(data.datasets,accountId);
    const snapshot={schema:SNAPSHOT_SCHEMA,requestId,accountId,coverage:'scoped_core_only_not_full',manifest,datasets:data.datasets};
    const plaintext=Buffer.from(JSON.stringify(snapshot),'utf8');
    if(plaintext.length>MAX_EXPORT_BYTES)throw new ScopedReadError('DSR snapshot exceeds 4 MiB');
    commitAttempted=true;
    await client.query('COMMIT');committed=true;
    return {snapshot,plaintext,scopeComplete:false,ready:false};
  }catch(e){failure=e;throw e;}
  finally{
    if(client){if(begun&&!commitAttempted&&!committed){try{await client.query('ROLLBACK')}catch(rb){if(!failure)failure=rb}}
      release(client,failure);
    }
  }
}
module.exports={readScopedDsrWithTicket,ScopedReadError,validateDatasets,READER_LOGIN};
