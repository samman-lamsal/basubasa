'use strict';
// Static source-contract assertions only. Never executes SQL or opens a database.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '..', 'review_proposals', '20261029_story_hold_consolidated_REVIEW_ONLY.sql'), 'utf8');
const code = source.replace(/^--.*$/gm, '');

test('review-only scope and no deployment/release commands', () => {
  assert.match(source, /REVIEW ONLY, NOT EXECUTION AUTHORIZATION/);
  assert.doesNotMatch(code, /\b(?:CREATE\s+EXTENSION|ALTER\s+ROLE|GRANT\s+ALL|DROP\s+TABLE|TRUNCATE|DELETE\s+FROM\s+public\.basubasa_story_reports)\b/i);
});
test('preflight requires exact tables/functions and active quarantine/hold triggers', () => {
  assert.match(code, /to_regclass\('public\.basubasa_media_deletion_seals_v1'\)/);
  assert.match(code, /to_regprocedure\('public\.basubasa_late_rights_quarantine_v1\(\)'\)/);
  assert.match(code, /basubasa_story_late_evidence_quarantine_v1/);
  assert.match(code, /basubasa_story_report_hold_insert/);
});
test('only known original or composite cleanup hold key accepted', () => {
  assert.match(code, /pk_columns IS DISTINCT FROM ARRAY\['media_id'\]::text\[\]/);
  assert.match(code, /pk_columns IS DISTINCT FROM ARRAY\['media_id','reason'\]::text\[\]/);
  assert.match(code, /PRIMARY KEY\(media_id,reason\)/);
});
test('never silently reset uncertainty', () => {
  assert.match(code, /preservation_unconfirmed boolean NOT NULL DEFAULT false/);
  assert.match(code, /OLD\.preservation_unconfirmed AND NOT NEW\.preservation_unconfirmed/);
  assert.match(code, /preservation_unconfirmed=true/);
});
test('evidence identity includes both reporter and owner locks', () => {
  for (const k of ['story_id','media_id','story_id_snapshot','owner_account_id','reporter_account_id'])
    assert.match(code, new RegExp('NEW\\.'+k+' IS DISTINCT FROM OLD\\.'+k));
});
test('unknown deletion seal and queue states abort', () => {
  assert.match(code, /Unknown deletion seal state/);
  assert.match(code, /Unknown cleanup queue state/);
  assert.match(code, /Deletion seal was not quarantined/);
});
test('no-seal ready media reaches a reason-scoped hold', () => {
  assert.match(code, /IF seal_state IS NOT NULL AND seal_state <> 'quarantined'/);
  assert.match(code, /media_status IS DISTINCT FROM 'ready'/);
  assert.match(code, /VALUES\(item,'basubasa_story_report',NULL\)/);
  assert.match(code, /ON CONFLICT\(media_id,reason\) DO UPDATE SET expires_at=NULL/);
});
test('advanced deletion cannot claim a new effective hold', () => {
  assert.match(code, /seal_state IN \('deleting','deleted','uncertain'\)/);
  assert.match(code, /queue_state IN \('tombstoned','retry','complete','uncertain'\)/);
  assert.match(code, /late_evidence_noted_at=clock_timestamp\(\)/);
});
test('closure deletes only Story hold reason, not independent reasons', () => {
  assert.match(code, /DELETE FROM public\.basubasa_media_cleanup_holds h\s+WHERE h\.media_id=item AND h\.reason='basubasa_story_report'/);
  assert.match(code, /WHERE r\.media_id=item AND r\.status IN \('pending','reviewing'\)/);
});
test('single migration proposal has no automatic backfill, role grants or HTTP admission bypass', () => {
  assert.match(source, /Deliberately NO backfill and NO role grants/);
  assert.doesNotMatch(code, /\bGRANT\b/);
  assert.doesNotMatch(code, /\bUPDATE\s+public\.stories\b/i);
});
