'use strict';
// INACTIVE REVIEW CANDIDATE. Requires independently reviewed private gateway SQL.
// The reader login must have NO direct SELECT on subject tables or ticket records.
// Never attests complete disclosure. The existing multipart service may consume
// this scoped result; it must wipe the returned plaintext after encryption.
const crypto = require('node:crypto');
const {validId} = require('./dsrExportEnvelope');
const {CATEGORY_PLAN,READER_LOGIN} = require('./dsrAccountSnapshotV1');
const {PAGE_ROWS,MAX_TOTAL_ROWS,MAX_TOTAL_BYTES,PART_TARGET_BYTES,SCHEMA} = require('./dsrScopedPagedPreview');
const {MAX_EXPORT_BYTES} = require('./dsrExportEnvelope');
class TicketedPageError extends Error {constructor(message){super(message);this.name='TicketedPageError';}}
const OWNERS=Object.freeze({account:'id',profile:'account_id',following:'follower_account_id',
  follow_requests_sent:'requester_account_id',blocked_accounts:'blocker_account_id',
  received_notifications:'recipient_account_id',uploaded_media:'owner_account_id',
  story_views_made:'viewer_account_id',user_reports:'reporter_account_id',
  illegal_reports_submitted:'reporter_account_id'});
function sha256(buffer){return crypto.createHash('sha256').update(buffer).digest('hex');}
function uuidEqual(a,b){return typeof a==='string'&&a.toLowerCase()===b.toLowerCase();}
function validateRow(name,plan,row,accountId,highlights){
  if (!row || typeof row!=='object' || Array.isArray(row) ||
      Object.keys(row).length!==plan.columns.length || Object.keys(row).some(k=>!plan.columns.includes(k)))
    throw new TicketedPageError('Unapproved DSR projection');
  if (name==='highlight_items') {
    if (!validId(row.highlight_id) || !highlights.has(row.highlight_id.toLowerCase()))
      throw new TicketedPageError('Unverified highlight association');
  } else if (!uuidEqual(row[OWNERS[name]||'account_id'],accountId))
    throw new TicketedPageError('Cross-account DSR row');
}
function orderValues(plan,row){
  return plan.order.split(',').map(k=>{
    const v=row[k.trim()];
    if(typeof v!=='string'&&typeof v!=='number')throw new TicketedPageError('Missing page order field');
    return v;
  });
}
function compareOrder(a,b){
  for(let i=0;i<a.length;i++){
    const x=a[i],y=b[i];
    if(typeof x!==typeof y) throw new TicketedPageError('Unstable DSR ordering type');
    if(x<y)return -1;
    if(x>y)return 1;
  }
  return 0;
}
function safeRelease(client,error){try{client.release(error||undefined)}catch(_){}}
async function collectTicketedPagedPreview({pool,requestId,accountId,ticket,user}={}){
  if(!pool||typeof pool.connect!=='function'||!validId(requestId)||!validId(accountId)||
     !Buffer.isBuffer(ticket)||ticket.length!==32)throw new TicketedPageError('Invalid ticketed DSR input');
  if(user!==undefined && (!user || !validId(user.id) || !uuidEqual(user.id,accountId) ||
     !validId(user.sessionId) || !Number.isSafeInteger(user.authVersion) || user.authVersion<0))
    throw new TicketedPageError('Invalid session-bound DSR subject');
  const parts=[];
  const checkSession=async client=>{
    const result=await require('./readCapability').signedRead(client,{user,operation:'account'});
    if(result?.outcome!=='ok' || result.account?.auth_version!==user.authVersion ||
       !['active','restricted'].includes(result.account.status) || !result.account.email_verified_at)
      throw new TicketedPageError('DSR session authorization failed');
  };
  let client,begun=false,commitAttempted=false,committed=false,failure=null;
  try{
    client=await pool.connect();
    // Intentional READ WRITE: gateway consumes the one-use ticket, while this role
    // has no table DML or subject-data SELECT grants. Snapshot remains repeatable.
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ');begun=true;
    await client.query("SET LOCAL lock_timeout = '3s'");
    await client.query("SET LOCAL statement_timeout = '30s'");
    await client.query("SET LOCAL transaction_timeout = '90s'");
    const role=await client.query('SELECT current_user AS current_role, session_user AS login_role');
    if(role.rowCount!==1 || role.rows?.[0]?.current_role!==READER_LOGIN ||
       role.rows?.[0]?.login_role!==READER_LOGIN)
      throw new TicketedPageError('Dedicated DSR read gateway login required');
    if(user!==undefined){
      await checkSession(client);
      const held=await client.query(
        'SELECT public.basubasa_dsr_multipart_candidate_lock_session($1::uuid,$2::uuid,$3::integer) AS held',
        [user.id,user.sessionId,user.authVersion]);
      if(held.rowCount!==1 || held.rows?.[0]?.held!==true)throw new TicketedPageError('DSR session lock denied');
    }
    const manifest={},highlights=new Set();let totalRows=0,totalBytes=0;
    for(const [name,plan] of Object.entries(CATEGORY_PLAN)){
      let offset=0,count=0,pending=[],pendingBytes=2,lastOrder=null;
      const digest=crypto.createHash('sha256');digest.update('[');
      const flush=()=>{
        if(!pending.length)return;
        const plaintext=Buffer.from(JSON.stringify({schema:SCHEMA,requestId,accountId,
          category:name,partIndex:parts.length,rows:pending}),'utf8');
        if(plaintext.length>PART_TARGET_BYTES||plaintext.length>MAX_EXPORT_BYTES){
          plaintext.fill(0);
          throw new TicketedPageError('DSR page part exceeded safe bound');
        }
        totalBytes+=plaintext.length;
        if(totalBytes>MAX_TOTAL_BYTES){plaintext.fill(0);throw new TicketedPageError('DSR preview total bytes exceeded safe bound');}
        parts.push({index:parts.length,category:name,rows:pending.length,bytes:plaintext.length,
          sha256:sha256(plaintext),plaintext});pending=[];pendingBytes=2;
      };
      for(;;){
        const res=await client.query(
          'SELECT public.basubasa_dsr_read_scoped_page($1::uuid,$2::uuid,$3::bytea,$4::text,$5::integer,$6::integer) AS page',
          [requestId,accountId,ticket,name,offset,PAGE_ROWS]);
        const p=res.rows?.[0]?.page;
        if(res.rowCount!==1 || !p||typeof p!=='object'||Array.isArray(p)||
            !uuidEqual(p.requestId,requestId)||!uuidEqual(p.accountId,accountId)||
            p.category!==name||p.offset!==offset||p.coverage!=='scoped_core_only_not_full'||
            !Array.isArray(p.rows)||p.rows.length>PAGE_ROWS||typeof p.hasMore!=='boolean'||
            (p.hasMore&&p.rows.length!==PAGE_ROWS))
          throw new TicketedPageError('Invalid subject-bound DSR gateway page');
        for(const row of p.rows){
          validateRow(name,plan,row,accountId,highlights);
          const order=orderValues(plan,row);
          if(lastOrder && compareOrder(order,lastOrder)<=0)
            throw new TicketedPageError('Duplicate or unordered DSR page');
          lastOrder=order;
          const encoded=JSON.stringify(row);
          const size=Buffer.byteLength(encoded,'utf8');
          if(size>PART_TARGET_BYTES-1024)throw new TicketedPageError('Oversized DSR row');
          if(pending.length&&pendingBytes+size+1024>PART_TARGET_BYTES)flush();
          pending.push(row);pendingBytes+=size+1;
          if(count)digest.update(',');digest.update(encoded);
          count++;totalRows++;
          if(totalRows>MAX_TOTAL_ROWS)throw new TicketedPageError('DSR preview row bound exceeded');
          if(name==='highlights')highlights.add(row.id.toLowerCase());
        }
        offset+=p.rows.length;
        if(!p.hasMore)break;
        if(offset>=MAX_TOTAL_ROWS)throw new TicketedPageError('DSR page bound exceeded');
      }
      flush();digest.update(']');
      manifest[name]={table:plan.table,rows:count,sha256:digest.digest('hex')};
    }
    if(manifest.account.rows!==1)throw new TicketedPageError('Subject account row missing');
    if(user!==undefined)await checkSession(client);
    commitAttempted=true;await client.query('COMMIT');committed=true;
    return {schema:SCHEMA,requestId,accountId,coverage:'scoped_core_only_not_full',
      previewOnly:true,scopeComplete:false,ready:false,manifest,parts,totalRows,totalBytes};
  }catch(e){failure=e;throw e;}
  finally{
    ticket.fill(0);
    if(!committed)for(const part of parts)part.plaintext.fill(0);
    if(client){if(begun&&!commitAttempted&&!committed){try{await client.query('ROLLBACK')}catch(rb){failure=failure||rb;}}
      safeRelease(client,failure);}
  }
}
module.exports={collectTicketedPagedPreview,TicketedPageError};
