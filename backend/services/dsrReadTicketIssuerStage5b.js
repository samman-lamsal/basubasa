'use strict';
// Inactive internal ticket issuer; never expose ticket bytes through HTTP/logging.
// A separately approved authority login and worker coordinator are still required.
const crypto=require('node:crypto');
const {validId}=require('./dsrExportEnvelope');
const ISSUER_LOGIN='basubasa_dsr_export_authority';
class TicketIssueError extends Error {constructor(msg){super(msg);this.name='TicketIssueError';}}
async function issueScopedDsrReadTicket({pool,requestId,accountId}={}){
  if(!pool||typeof pool.connect!=='function'||!validId(requestId)||!validId(accountId))
    throw new TicketIssueError('Invalid ticket request');
  const ticket=crypto.randomBytes(32);let client,begun=false,commitAttempted=false,committed=false,failure=null;
  try{
    client=await pool.connect();
    await client.query('BEGIN');begun=true;
    await client.query("SET LOCAL lock_timeout = '3s'");
    await client.query("SET LOCAL statement_timeout = '20s'");
    const ident=await client.query('SELECT current_user AS current_role, session_user AS login_role');
    if(ident.rowCount!==1||ident.rows?.[0]?.current_role!==ISSUER_LOGIN||
      ident.rows?.[0]?.login_role!==ISSUER_LOGIN)throw new TicketIssueError('Dedicated DSR ticket issuer required');
    const r=await client.query('SELECT public.basubasa_dsr_issue_scoped_read_ticket($1::uuid,$2::uuid,$3::bytea) AS issued',
      [requestId,accountId,ticket]);
    if(r.rowCount!==1||r.rows?.[0]?.issued!==true)throw new TicketIssueError('Ticket issue rejected');
    commitAttempted=true;await client.query('COMMIT');committed=true;
    return {ticket,requestId,accountId};
  }catch(e){failure=e;ticket.fill(0);throw e;}
  finally{
    if(client){if(begun&&!commitAttempted&&!committed){try{await client.query('ROLLBACK')}catch(e){if(!failure)failure=e}}
      try{client.release(failure||undefined)}catch(_){}}
  }
}
module.exports={issueScopedDsrReadTicket,ISSUER_LOGIN,TicketIssueError};
