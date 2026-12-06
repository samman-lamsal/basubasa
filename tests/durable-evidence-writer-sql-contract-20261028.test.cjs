'use strict';
// SOURCE-ONLY / NO DATABASE / NO NETWORK CONTRACT REVIEW.
// These checks are NOT evidence of PG18 SQL syntax, privilege, deadlock, or runtime correctness.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const deltaPath = path.join(root, 'review_proposals/20261028_durable_evidence_quarantine_delta_REVIEW_ONLY.sql');
const originalPath = path.join(root, 'review_proposals/20261028_durable_media_deletion_coordination_REVIEW_ONLY.sql');
const schemaPath = path.join(root, 'runner/references/schema-only.sql');
const oldManifestPath = path.join(root, 'tools/durable-deletion-pg18/manifest.json');
const hash = s => crypto.createHash('sha256').update(s).digest('hex');
const delta = fs.readFileSync(deltaPath, 'utf8');
const original = fs.readFileSync(originalPath, 'utf8');
const schema = fs.readFileSync(schemaPath, 'utf8');
const manifest = JSON.parse(fs.readFileSync(oldManifestPath, 'utf8'));
const section = (text, start, end) => {
  const i = text.indexOf(start);
  assert.ok(i >= 0, `Missing ${start}`);
  const j = text.indexOf(end, i + start.length);
  assert.ok(j > i, `Missing end ${end}`);
  return text.slice(i, j);
};
const func = section(delta, 'CREATE OR REPLACE FUNCTION public.basubasa_late_rights_quarantine_v1()', 'REVOKE ALL ON FUNCTION public.basubasa_late_rights_quarantine_v1()');
const story = section(func, "ELSIF TG_TABLE_NAME = 'basubasa_story_reports' THEN", "ELSIF TG_TABLE_NAME = 'basubasa_child_safety_reports' THEN");
const storyTrigger = section(delta, 'CREATE TRIGGER basubasa_story_late_evidence_quarantine_v1', 'DROP TRIGGER IF EXISTS basubasa_cleanup_hold_late_evidence_quarantine_v1');
const holdTrigger = section(delta, 'CREATE TRIGGER basubasa_cleanup_hold_late_evidence_quarantine_v1', 'COMMIT;');

test('frozen five-case PG18 manifest remains unchanged and execution prohibited', () => {
  assert.equal(hash(fs.readFileSync(oldManifestPath)), '5c57f833279bd8ced9aba39a6d611821d3619a9989acda861551decd50252608');
  assert.equal(manifest.execution_constraints.execution_permitted, false);
  assert.equal(manifest.expected_cases, 5);
  assert.equal(manifest.sources['review_proposals/20261028_durable_media_deletion_coordination_REVIEW_ONLY.sql'], hash(original));
});

test('reference SQL remains exactly previously pinned', () => {
  assert.equal(hash(original), '4bbb8565f4adf9829eaaa0ac6fde5142e2bbc144a9e1640a02a315ab48030c7d');
  assert.equal(hash(schema), 'ebacf20b435e85282427ba4cc05975b391055ef8bf3ae236ee38c1cbf5828750');
});

test('delta is clearly review-only, transaction-wrapped and gated on required schema', () => {
  assert.match(delta, /REVIEW ONLY DELTA/);
  assert.match(delta, /\bBEGIN;/);
  assert.match(delta, /\bCOMMIT;/);
  assert.match(delta, /SET LOCAL lock_timeout/);
  assert.match(delta, /to_regclass\('public\.basubasa_media_deletion_seals_v1'\)/);
  assert.match(delta, /to_regclass\('public\.stories'\)/);
});

test('story_id lookup resolves actual story media under a row-stabilizing lock', () => {
  assert.match(story, /IF NEW\.story_id IS NOT NULL THEN/);
  assert.match(story, /SELECT s\.media_id INTO resolved_story_media\s+FROM public\.stories AS s\s+WHERE s\.id = NEW\.story_id\s+FOR SHARE OF s;/);
  assert.match(story, /IF NOT FOUND OR resolved_story_media IS NULL THEN/);
});

test('story_id and explicit media_id conflict aborts rather than choosing one', () => {
  assert.match(story, /NEW\.media_id IS NOT NULL\s+AND NEW\.media_id IS DISTINCT FROM resolved_story_media/);
  assert.match(story, /RAISE EXCEPTION 'Story report media identity mismatch'/);
  assert.match(story, /ERRCODE = '55000'/);
});

test('valid story_id-only report stores canonical media_id for the preexisting AFTER INSERT hold trigger', () => {
  assert.match(story, /NEW\.media_id := resolved_story_media;/);
  assert.match(story, /refs := CASE WHEN NEW\.media_id IS NULL THEN ARRAY\[\]::uuid\[\] ELSE ARRAY\[NEW\.media_id\] END/);
  assert.match(schema, /CREATE TRIGGER basubasa_story_report_hold_insert AFTER INSERT ON public\.basubasa_story_reports/);
  assert.match(schema, /item := CASE WHEN TG_OP = 'DELETE' THEN OLD\.media_id ELSE NEW\.media_id END IF|item := CASE WHEN TG_OP = 'DELETE' THEN OLD\.media_id ELSE NEW\.media_id END;/);
});

test('story report trigger runs for insert and story_id/media_id edits', () => {
  assert.match(storyTrigger, /BEFORE INSERT OR UPDATE OF story_id, media_id\s+ON public\.basubasa_story_reports/);
  assert.match(storyTrigger, /FOR EACH ROW EXECUTE FUNCTION public\.basubasa_late_rights_quarantine_v1/);
});

test('cleanup-hold quarantine trigger fires for expiry renewal and reason changes', () => {
  assert.match(holdTrigger, /BEFORE INSERT OR UPDATE OF media_id, expires_at, reason\s+ON public\.basubasa_media_cleanup_holds/);
  assert.match(holdTrigger, /FOR EACH ROW EXECUTE FUNCTION public\.basubasa_late_rights_quarantine_v1/);
});

test('existing quarantine state and late evidence uncertainty protocols are preserved', () => {
  assert.match(func, /SET state = 'quarantined'/);
  assert.match(func, /WHERE media_id = media_ref AND state = 'sealed'/);
  assert.match(func, /WHERE media_id = media_ref FOR UPDATE/);
  assert.match(func, /observed_state IN \('deleting', 'deleted', 'uncertain'\)/);
  assert.match(func, /preservation_unconfirmed = true/);
});

test('copyright, Reel-audio, child-safety and cleanup-hold reference handling match original', () => {
  const oldFunction = section(original, 'CREATE OR REPLACE FUNCTION public.basubasa_late_rights_quarantine_v1()', 'REVOKE ALL ON FUNCTION public.basubasa_late_rights_quarantine_v1()');
  const stripStory = s => s.replace(/    ELSIF TG_TABLE_NAME = 'basubasa_story_reports' THEN[\s\S]*?(?=    ELSIF TG_TABLE_NAME = 'basubasa_child_safety_reports' THEN)/, '').replace(/    resolved_story_media uuid;\n/, '');
  assert.equal(stripStory(func), stripStory(oldFunction));
});

test('review-only SQL does not install broad roles or call R2 or physical deletion workers', () => {
  assert.doesNotMatch(delta, /\b(?:GRANT\s+ALL|ALTER\s+ROLE|CREATE\s+ROLE|DROP\s+TABLE|TRUNCATE\s+TABLE|DELETE\s+FROM|pg_terminate_backend|dblink|aws_s3)\b/i);
  assert.doesNotMatch(delta, /\b(?:DeleteObject|BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE\s*=\s*true)\b/);
});

test('case of missing Story without media is explicitly treated as unresolved, not preserved', () => {
  assert.match(story, /IF NOT FOUND OR resolved_story_media IS NULL THEN/);
  assert.match(story, /RAISE EXCEPTION 'Referenced Story evidence media cannot be resolved'/);
  assert.match(story, /A deleted Story may be reported using story_id_snapshot/);
});
