'use strict';
// INACTIVE: private scoped 24-category preview only. No writer or HTTP integration.
// This MUST NEVER be considered a disclosure-approved complete DSR export.
const crypto = require('node:crypto');
const {validId, MAX_EXPORT_BYTES} = require('./dsrExportEnvelope');
const {CATEGORY_PLAN, READER_LOGIN} = require('./dsrAccountSnapshotV1');

const PAGE_ROWS = 250;
const MAX_TOTAL_ROWS = 25000;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const PART_TARGET_BYTES = 1024 * 1024;
const SCHEMA = 'basubasa-dsr-scoped-page-preview-v1';
const ownerOverrides = Object.freeze({
  account:'id', profile:'account_id', following:'follower_account_id',
  follow_requests_sent:'requester_account_id',blocked_accounts:'blocker_account_id',
  received_notifications:'recipient_account_id',uploaded_media:'owner_account_id',
  story_views_made:'viewer_account_id',user_reports:'reporter_account_id',
  illegal_reports_submitted:'reporter_account_id',
});
class DsrPagedPreviewError extends Error {
  constructor(message) {super(message);this.name='DsrPagedPreviewError';}
}
function hash(data) {return crypto.createHash('sha256').update(data).digest('hex');}
function pagedSql(plan) {
  // SQL fragments originate ONLY from CATEGORY_PLAN, never from callers.
  if (!Object.values(CATEGORY_PLAN).includes(plan)) throw new DsrPagedPreviewError('Unapproved scoped table');
  const orderFields = plan.order.split(',').map(s=>s.trim());
  if (!orderFields.length || orderFields.some(f=>!plan.columns.includes(f) || !/^[a-z][a-z0-9_]*$/.test(f)))
    throw new DsrPagedPreviewError('Unapproved scoped ordering');
  const select = plan.columns.map(c=>`t."${c}"`).join(', ');
  return `SELECT ${select} FROM public."${plan.table}" t WHERE ${plan.predicate} ORDER BY ${orderFields.map(f=>`t."${f}"`).join(', ')} LIMIT $2::integer OFFSET $3::integer`;
}
function validateRow(name, plan, row, accountId, highlightIds) {
  if (!row || typeof row !== 'object' || Array.isArray(row) ||
      Object.keys(row).length !== plan.columns.length ||
      Object.keys(row).some(k=>!plan.columns.includes(k)))
    throw new DsrPagedPreviewError('Invalid scoped projection');
  if (name === 'highlight_items') {
    if (typeof row.highlight_id !== 'string' || !highlightIds.has(row.highlight_id.toLowerCase()))
      throw new DsrPagedPreviewError('Unverified highlight ownership');
  } else {
    const key=ownerOverrides[name] || 'account_id';
    if (typeof row[key]!=='string' || row[key].toLowerCase()!==accountId.toLowerCase())
      throw new DsrPagedPreviewError('Cross-account scoped row rejected');
  }
}
function rowKey(plan, row) {
  const values = plan.order.split(',').map(s=>row[s.trim()]);
  if (values.some(x=>x===null || x===undefined || (typeof x!=='string' && typeof x!=='number')))
    throw new DsrPagedPreviewError('Missing stable page order');
  return JSON.stringify(values);
}
async function collectScopedPagedPreview({pool,requestId,accountId}={}) {
  if (!pool || typeof pool.connect!=='function' || !validId(requestId) || !validId(accountId))
    throw new DsrPagedPreviewError('Invalid scoped preview request');
  let client, begun=false, commitAttempted=false, committed=false, failure=null;
  try {
    client=await pool.connect();
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');begun=true;
    await client.query("SET LOCAL lock_timeout = '3s'");
    await client.query("SET LOCAL statement_timeout = '30s'");
    await client.query("SET LOCAL transaction_timeout = '90s'"); // PG18 lab/target only
    const ident=await client.query("SELECT current_user AS current_role, session_user AS login_role, current_setting('transaction_read_only') AS read_only");
    if (ident.rowCount!==1 || ident.rows?.[0]?.current_role!==READER_LOGIN ||
        ident.rows?.[0]?.login_role!==READER_LOGIN || ident.rows?.[0]?.read_only!=='on')
      throw new DsrPagedPreviewError('Dedicated read-only export reader required');
    const req=await client.query('SELECT id,account_id,request_type,status FROM public.basubasa_data_subject_requests WHERE id=$1::uuid AND account_id=$2::uuid',[requestId,accountId]);
    if(req.rowCount!==1 || req.rows?.[0]?.id?.toLowerCase()!==requestId.toLowerCase() ||
       req.rows?.[0]?.account_id?.toLowerCase()!==accountId.toLowerCase() ||
       !['access','portability'].includes(req.rows[0].request_type) || req.rows[0].status!=='processing')
      throw new DsrPagedPreviewError('Scoped preview request unavailable');

    const parts=[], manifest={};
    let totalRows=0,totalBytes=0;
    const highlightIds=new Set();
    for(const [name,plan] of Object.entries(CATEGORY_PLAN)) {
      const sql=pagedSql(plan), keys=new Set();
      const wholeDigest=crypto.createHash('sha256'); wholeDigest.update('[');
      let offset=0,count=0, pending=[],pendingBytes=2;
      const flush = () => {
        if(!pending.length) return;
        const payload=Buffer.from(JSON.stringify({schema:SCHEMA,requestId,accountId,category:name,
          partIndex:parts.length,rows:pending}),'utf8');
        if (payload.length>MAX_EXPORT_BYTES || payload.length>PART_TARGET_BYTES)
          throw new DsrPagedPreviewError('Scoped preview part exceeds limit');
        totalBytes+=payload.length;
        if(totalBytes>MAX_TOTAL_BYTES)throw new DsrPagedPreviewError('Scoped preview exceeds total byte limit');
        parts.push({index:parts.length,category:name,rows:pending.length,bytes:payload.length,
          sha256:hash(payload),plaintext:payload});
        pending=[];pendingBytes=2;
      };
      while (true) {
        if(offset > MAX_TOTAL_ROWS)throw new DsrPagedPreviewError('Scoped preview exceeds total row limit');
        const result=await client.query(sql,[accountId,PAGE_ROWS+1,offset]);
        if(!Array.isArray(result.rows) || result.rowCount!==result.rows.length || result.rows.length>PAGE_ROWS+1)
          throw new DsrPagedPreviewError('Invalid scoped page result');
        const page=result.rows.slice(0,PAGE_ROWS);
        for(const row of page){
          validateRow(name,plan,row,accountId,highlightIds);
          const key=rowKey(plan,row);
          if(keys.has(key)) throw new DsrPagedPreviewError('Duplicate scoped ordering key');
          keys.add(key);
          const serialized=JSON.stringify(row);
          if(!serialized || Buffer.byteLength(serialized,'utf8')>PART_TARGET_BYTES-1024)
            throw new DsrPagedPreviewError('Oversized scoped row');
          const rowBytes=Buffer.byteLength(serialized,'utf8');
          if (pending.length && pendingBytes+rowBytes+1+1024>PART_TARGET_BYTES)flush();
          pending.push(row);pendingBytes+=rowBytes+1;
          if(count) wholeDigest.update(',');
          wholeDigest.update(serialized);
          count++;totalRows++;
          if(totalRows>MAX_TOTAL_ROWS) throw new DsrPagedPreviewError('Scoped preview exceeds total row limit');
          if(name==='highlights' && typeof row.id==='string')highlightIds.add(row.id.toLowerCase());
        }
        offset+=page.length;
        if(result.rows.length<=PAGE_ROWS)break;
      }
      flush();wholeDigest.update(']');
      manifest[name]={table:plan.table,rows:count,sha256:wholeDigest.digest('hex')};
    }
    if(manifest.account.rows!==1)throw new DsrPagedPreviewError('Subject account missing');
    commitAttempted=true;await client.query('COMMIT');committed=true;
    return {schema:SCHEMA,requestId,accountId,coverage:'scoped_core_only_not_full',
      ready:false,scopeComplete:false,previewOnly:true,manifest,parts,totalRows,totalBytes};
  }catch(e){failure=e;throw e;}
  finally{
    if(client){
      if(begun && !commitAttempted && !committed){try{await client.query('ROLLBACK');}catch(rb){if(!failure)failure=rb;}}
      try{client.release(failure||undefined);}catch(_){}
    }
  }
}
module.exports={collectScopedPagedPreview,DsrPagedPreviewError,pagedSql,SCHEMA,PAGE_ROWS,
  MAX_TOTAL_ROWS,MAX_TOTAL_BYTES,PART_TARGET_BYTES};
