'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const {STATES, change} = require('../backend/services/mediaDeletionLeaseProtocol');
const base = Object.freeze({state:STATES.SEALED,token:null});
const t = '77d7d09a-8b9c-435a-ace1-42ca52715c70';
const now = 1792200000000;
const held = change(base,'BEGIN_DELETE',{token:t,now});
const fail = fn => assert.throws(fn,e=>e.code === 'MEDIA_DELETE_LEASE_REJECTED');
const sql = fs.readFileSync(path.join(root,'review_proposals/20261017_media_deletion_seal_lease_REVIEW_ONLY.sql'),'utf8');
const intake = fs.readFileSync(path.join(root,'review_proposals/20261017_late_rights_evidence_quarantine_REVIEW_ONLY.sql'),'utf8');
test('pre-I/O quarantined state and post-I/O uncertain state have distinct identities',()=>{
  assert.notEqual(STATES.QUARANTINED, STATES.UNCERTAIN);
  assert.equal(held.state, STATES.DELETING);
  assert.equal(change(held,'DELETE_IO_FAILED',{token:t,now:now+1}).state,STATES.UNCERTAIN);
});
test('ambiguous result never returns media to evidence-preserving quarantine',()=>{
  const unknown = change(held,'RECOVER_AMBIGUOUS',{token:t,now:now+2});
  assert.equal(unknown.state,STATES.UNCERTAIN);
  assert.notEqual(unknown.state,STATES.QUARANTINED);
  assert.equal(unknown.token,null);
  assert.equal(Object.isFrozen(unknown),true);
});
test('uncertain media cannot be claimed again, marked deleted, or reopened by pure contract',()=>{
  const unknown = change(held,'RECOVER_AMBIGUOUS',{token:t,now:now+2});
  for(const event of ['BEGIN_DELETE','MARK_DELETED','RECOVER_AMBIGUOUS','DELETE_IO_FAILED','RETURN_TO_READY']){
    fail(()=>change(unknown,event,{token:t,now:now+3,objectAbsentVerified:true}));
  }
});
test('a wrong token cannot trigger ambiguity recovery or evidence claim',()=>{
  fail(()=>change(held,'RECOVER_AMBIGUOUS',{token:'a956267e-f89e-4dde-9d46-33a780290170',now:now+1}));
  fail(()=>change(held,'DELETE_IO_FAILED',{token:'a956267e-f89e-4dde-9d46-33a780290170',now:now+1}));
});
test('review-only lease table separates quarantined and uncertain states',()=>{
  assert.match(sql,/state\s+text\s+NOT NULL CHECK \(state IN \('sealed','deleting','deleted','quarantined','uncertain'\)\)/);
  assert.match(sql,/UNCERTAIN.*not QUARANTINED/);
  assert.match(sql,/CHECK \(\(state = 'deleting'\) = \(token IS NOT NULL\)\)/);
});
test('late rights cannot claim preserved media from uncertain state',()=>{
  assert.match(intake,/observed_state IN \('deleting','deleted','uncertain'\)/);
  assert.match(intake,/USING ERRCODE = '55000'/);
  assert.match(intake,/WHERE media_id = media_ref AND state = 'sealed'/);
  assert.doesNotMatch(intake,/state\s*=\s*'sealed'\s*,/);
});
test('still source-fenced: physical deletion cannot be authorized by either proposal',()=>{
  const remover=fs.readFileSync(path.join(root,'backend/services/mediaCleanupObjectRemover.js'),'utf8');
  assert.match(remover,/MEDIA_LEASE_PROTOCOL_UNACCEPTED/);
  assert.doesNotMatch(sql,/^\s*GRANT\s+/im);
  assert.doesNotMatch(intake,/^\s*GRANT\s+/im);
});
const fence=fs.readFileSync(path.join(root,'review_proposals/20261017_media_seal_state_fence_REVIEW_ONLY.sql'),'utf8');
test('database draft fences direct deletion of seal history',()=>{
  assert.match(fence,/IF TG_OP = 'DELETE' THEN/);
  assert.match(fence,/BEFORE INSERT OR UPDATE OR DELETE ON public\.basubasa_media_deletion_seals_v1/);
  assert.match(fence,/Deletion seal history cannot be deleted/);
});
test('draft seal insert guard rejects forged deleting/deleted entries',()=>{
  assert.match(fence,/IF TG_OP = 'INSERT' THEN/);
  assert.match(fence,/NEW\.state IS DISTINCT FROM 'sealed'/);
  assert.match(fence,/NEW\.token IS NOT NULL OR NEW\.deleted_at IS NOT NULL/);
});
test('draft state machine only permits sealed quarantine, claim and uncertainty',()=>{
  assert.match(fence,/OLD\.state = 'sealed' AND NEW\.state = 'quarantined'/);
  assert.match(fence,/OLD\.state = 'sealed' AND NEW\.state = 'deleting'/);
  assert.match(fence,/OLD\.state = 'deleting' AND NEW\.state = 'uncertain'/);
  assert.doesNotMatch(fence,/OLD\.state\s*=\s*'uncertain'\s+AND NEW\.state/);
});
test('review transition guard cannot claim independent object-absence verification',()=>{
  assert.match(fence,/Physical deletion finalization is not authorized/);
  assert.match(fence,/NEW\.deleted_at IS NOT NULL/);
  assert.doesNotMatch(fence,/^\s*GRANT\s+/im);
  assert.doesNotMatch(fence,/deleteObject\(|\bunlink\(/);
});
