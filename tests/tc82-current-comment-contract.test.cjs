'use strict';
// Static current-source checks only; real SQL assertions live in the disposable runner.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');
test('current reader retains the reviewed TC78 semantics without historical schema substitutions', () => {
  const candidate = read('review_proposals/tc78_comment_identity_20261104/20261104_tc78_comment_reader_identity_fence_REVIEW_ONLY.sql').split('\n').slice(2).join('\n');
  assert.equal(read('backend/migrations/20261102_comment_reader_capability_completion_REVIEW_ONLY.sql'), candidate);
});
test('both current writers include TC78 parent fences and explicit NULL rejection', () => {
  let candidate = read('review_proposals/tc78_comment_identity_20261104/20261104_tc78_comment_writer_parent_fence_REVIEW_ONLY.sql').split('\n').slice(2).join('\n');
  candidate = candidate.replace("OR par.author_mode<>'anonymous'", "OR par.author_mode IS NULL OR par.author_mode<>'anonymous'")
    .replace("OR par.author_mode NOT IN ('normal','anonymous')", "OR par.author_mode IS NULL OR par.author_mode NOT IN ('normal','anonymous')");
  assert.equal(read('backend/migrations/20261102_comment_v2_http_sql_completion_REVIEW_ONLY.sql'), candidate);
});
test('fixture ownership excludes dependent sequences and ACL checks avoid record alias collision', () => {
  assert.match(read('tools/integrated-evidence-review-20261029/fixture-roles.sql'), /d\.refobjsubid>0 AND d\.deptype IN \('a','i'\)/);
  const checks = read('tools/integrated-evidence-review-20261029/fixture-check.sql');
  assert.doesNotMatch(checks, /JOIN pg_roles r ON/);
  assert.match(checks, /owner_role\.rolsuper OR owner_role\.rolcanlogin OR owner_role\.rolbypassrls/);
});
test('default identity capabilities remain closed', () => {
  const readiness = require('../backend/services/identitySchemaReadiness');
  assert.equal(readiness.IDENTITY_SCHEMA_READY, false);
  assert.equal(readiness.IDENTITY_WRITERS_READY, false);
});
