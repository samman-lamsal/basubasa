'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const sql = fs.readFileSync(path.resolve(__dirname,'../backend/migrations/20261024_dsr_scoped_reader_ticket_GATE_REVIEW_ONLY.sql'),'utf8');
const issuer = sql.split('CREATE FUNCTION public.basubasa_dsr_issue_scoped_read_ticket(',2)[1]
  .split('CREATE FUNCTION public.basubasa_dsr_read_scoped_snapshot(',1)[0];

test('expired unused ticket is cleaned under the locked DSR request before reissue', () => {
  assert.match(issuer,/SELECT \* INTO v_req[\s\S]*?FOR UPDATE;/);
  assert.match(issuer,/v_now:=clock_timestamp\(\);[\s\S]*?DELETE FROM public\.basubasa_dsr_export_read_tickets[\s\S]*?INSERT INTO public\.basubasa_dsr_export_read_tickets/);
  assert.match(issuer,/WHERE request_id=p_request_id AND consumed_at IS NULL AND expires_at<=v_now/);
});
test('no deletion of current unexpired or already-consumed tickets', () => {
  const deletes = [...issuer.matchAll(/DELETE FROM public\.basubasa_dsr_export_read_tickets/g)];
  assert.equal(deletes.length,1);
  assert.match(issuer,/expires_at<=v_now/);
  assert.doesNotMatch(issuer,/DELETE FROM public\.basubasa_dsr_export_read_tickets\s*;/);
});
test('ticket issuer still checks dedicated login and processing account/request', () => {
  assert.match(issuer,/session_user <> 'basubasa_dsr_export_authority'/);
  assert.match(issuer,/v_req.account_id<>p_account_id/);
  assert.match(issuer,/v_req.status<>'processing'/);
  assert.match(issuer,/VALUES \(pg_catalog.sha256\(p_ticket\),p_request_id,p_account_id,v_now,v_now\+INTERVAL '120 seconds'\)/);
});
test('ticket-reader remains one-use, account-bound, and not full completeness', () => {
  const reader = sql.split('CREATE FUNCTION public.basubasa_dsr_read_scoped_snapshot(',2)[1];
  assert.match(reader,/consumed_at IS NULL AND expires_at>clock_timestamp\(\)/);
  assert.match(reader,/account_id=p_account_id/);
  assert.match(reader,/'scoped_core_only_not_full'/);
});
