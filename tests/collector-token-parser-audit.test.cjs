'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
// Synthetic authority only; this suite cannot authorize collector execution.
process.env.BASUBASA_COLLECTOR_SIGNING_KEY = crypto.randomBytes(32).toString('hex');
const auth = require('../backend/services/collectorSignedAuth');
test('malformed signature encodings reject without exceptions', () => {
  const valid = auth.createApprovalToken('read', 'fixture', 'reviewer').token;
  const payload = valid.split('.')[0];
  for (const signature of ['', '00', 'g'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 'a'.repeat(64)+'\n']) {
    assert.equal(auth.verifyApprovalToken(payload+'.'+signature, 'read', 'fixture'), null);
  }
});
test('oversized and noncanonical payloads reject', () => {
  const valid = auth.createApprovalToken('read', 'fixture', 'reviewer').token;
  assert.equal(auth.verifyApprovalToken('a'.repeat(10000)+'.'+'a'.repeat(64)), null);
  const [body, sig] = valid.split('.');
  assert.equal(auth.verifyApprovalToken(body+'=.'+sig), null);
});
test('signed invalid lifetime is rejected before nonce consumption', () => {
  const now = Date.now();
  for (const [iat, exp] of [[now, now], [now, now-1], [now, now+300001], [now+0.5,now+1000]]) {
    const payload = JSON.stringify({action:'read',targetId:'fixture',actorId:'reviewer',nonce:crypto.randomBytes(16).toString('hex'),iat,exp});
    const sig = crypto.createHmac('sha256', process.env.BASUBASA_COLLECTOR_SIGNING_KEY).update(payload).digest('hex');
    assert.equal(auth.verifyApprovalToken(Buffer.from(payload).toString('base64url')+'.'+sig), null);
  }
});
test('valid token retains existing single-process replay rejection', () => {
  const {token}=auth.createApprovalToken('read','fixture','reviewer');
  assert.ok(auth.verifyApprovalToken(token,'read','fixture'));
  assert.equal(auth.verifyApprovalToken(token,'read','fixture'),null);
});
