"use strict";
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root,p), 'utf8');
const sql = read('review_proposals/20261029_story_hold_fk_compatible_consolidated_REVIEW_ONLY.sql');
const old = read('review_proposals/20261029_story_hold_consolidated_REVIEW_ONLY.sql');
const migration = read('backend/migrations/20261013_fasttrack_story_reports.sql');
const sha = (s) => require('node:crypto').createHash('sha256').update(s).digest('hex');

test('original accepted review-only SQL remains byte-identical (not a migration chain)', () => {
  assert.equal(sha(old), '5a9cb9773e48e30277a39fb0a0798a2c196abfa371265276c0c2d95327466ae3');
  assert.match(sql, /SUPERSEDES.*earlier consolidated proposal/);
});
test('reference schema has 3 ON DELETE SET NULL foreign keys that conflict with old trigger', () => {
  for(const [field,target] of [['story_id','stories'],['owner_account_id','accounts'],['reporter_account_id','accounts']]) {
    assert.match(migration, new RegExp(`${field}\\s+uuid\\s+REFERENCES\\s+public\\.${target}\\(id\\)\\s+ON\\s+DELETE\\s+SET\\s+NULL`,'i'));
  }
});
test('snapshot and media identity remain absolutely immutable', () => {
  assert.match(sql, /NEW\.media_id IS DISTINCT FROM OLD\.media_id/);
  assert.match(sql, /NEW\.story_id_snapshot IS DISTINCT FROM OLD\.story_id_snapshot/);
  assert.match(sql, /RAISE EXCEPTION 'Filed Story report immutable media\/snapshot changed'/);
});
test('each nullable FK may only transition from a non-null value to NULL', () => {
  for(const field of ['story_id','owner_account_id','reporter_account_id']) {
    assert.match(sql, new RegExp(`NEW\\.${field} IS DISTINCT FROM OLD\\.${field}\\s+AND NOT \\(OLD\\.${field} IS NOT NULL AND NEW\\.${field} IS NULL\\)`));
  }
});
test('enforcement is inside the BEFORE UPDATE trigger, not an optional application check', () => {
  assert.match(sql, /CREATE TRIGGER basubasa_story_report_identity_lock_v1\s+BEFORE UPDATE ON public\.basubasa_story_reports FOR EACH ROW/);
  assert.match(sql, /RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog/);
});
test('old table-wide UPDATE grants are revoked from PUBLIC and ordinary runtime role', () => {
  assert.match(sql,/REVOKE UPDATE ON TABLE public\.basubasa_story_reports FROM PUBLIC, socialapp/);
  assert.match(migration, /GRANT SELECT, INSERT, UPDATE ON public\.basubasa_story_reports TO socialapp/);
});
test('moderation columns are individually granted without identity columns', () => {
  assert.match(sql,/GRANT UPDATE\(status, reviewed_by_account_id, reviewed_at, note,\s*action_taken, closed_at\)\s+ON TABLE public\.basubasa_story_reports TO socialapp/);
  assert.doesNotMatch(sql,/GRANT\s+(?:ALL|UPDATE)\s+ON TABLE public\.basubasa_story_reports TO socialapp/);
});
test('post-revocation effective privilege check rejects inherited identity UPDATE', () => {
  assert.match(sql,/to_regrole\('socialapp'\) IS NULL/);
  assert.match(sql,/has_column_privilege\('socialapp','public\.basubasa_story_reports',\s*forbidden_col,'UPDATE'\)/);
  for (const field of ['story_id','owner_account_id','reporter_account_id','story_id_snapshot','media_id','preservation_unconfirmed']) {
    assert.ok(sql.includes(`'${field}'`), `${field} lacks permission fence`);
  }
});
test('preservation uncertainty cannot be reset through a report update', () => {
  assert.match(sql,/OLD\.preservation_unconfirmed AND NOT NEW\.preservation_unconfirmed/);
});
test('independent hold reasons and no-seal safeguards remain', () => {
  assert.match(sql,/PRIMARY KEY\(media_id,reason\)/);
  assert.match(sql,/ON CONFLICT\(media_id,reason\) DO UPDATE SET expires_at=NULL/);
  assert.match(sql,/IF seal_state='sealed' THEN/);
  assert.match(sql,/seal_state IN \('deleting','deleted','uncertain'\)/);
});
test('proposal is explicitly offline only and never enables deletion or public late intake', () => {
  assert.match(sql,/REVIEW ONLY/);
  assert.match(sql,/does not grant HTTP late-reporting/);
  assert.match(sql,/physical\s*(?:--\s*)?R2 deletion switch must remain OFF/i);
  assert.doesNotMatch(sql, /\bCOPY\s+.+\bPROGRAM\b/);
});
test('illustrative nullable-FK transitions reject rebinding and restoration', () => {
  // This is NOT an executable PostgreSQL trigger test. It checks the intended
  // truth table to prevent accidental widening of the SQL acceptance contract.
  const allowed = (prev,next) => prev===next || (prev!==null && next===null);
  assert.equal(allowed('story-A','story-B'),false);
  assert.equal(allowed(null,'story-A'),false);
  assert.equal(allowed('story-A',null),true);
  assert.equal(allowed(null,null),true);
  assert.equal(allowed('story-A','story-A'),true);
});
