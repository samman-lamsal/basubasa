"use strict";
// SOURCE-ONLY contract checks. No SQL execution and no mocked "PG18 PASS" claim.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const root = path.resolve(__dirname,'..');
const sql = fs.readFileSync(path.join(root,'review_proposals/20261028_story_evidence_hold_independence_REVIEW_ONLY.sql'),'utf8');
const base = fs.readFileSync(path.join(root,'runner/references/schema-only.sql'),'utf8');
const delta = fs.readFileSync(path.join(root,'review_proposals/20261028_durable_evidence_quarantine_delta_REVIEW_ONLY.sql'),'utf8');
const safety = fs.readFileSync(path.join(root,'backend/services/childSafetyService.js'),'utf8');
const hash = s => crypto.createHash('sha256').update(s).digest('hex');

test('reference schema is the historical pinned baseline', () => assert.equal(hash(base),'ebacf20b435e85282427ba4cc05975b391055ef8bf3ae236ee38c1cbf5828750'));
test('previous evidence delta source pin remains unchanged', () => assert.equal(hash(delta),'8de6e192fc91cc325f11b643c158f96cbe487baa6657d69325039a0a5e28e931'));
test('child safety report writer requires reason-scoped uniqueness', () => assert.match(safety, /ON CONFLICT\s*\(media_id,\s*reason\)/));
test('original reference unique key was per-media only', () => assert.match(base,/ADD CONSTRAINT basubasa_media_cleanup_holds_pkey PRIMARY KEY \(media_id\)/));
test('review delta requires earlier schema and does not execute', () => { assert.match(sql,/Expected schema and both earlier review-only deltas are required/); assert.match(sql,/DO NOT RUN on any installed/); });
test('new primary key preserves independent hold reasons', () => { assert.match(sql,/DROP CONSTRAINT basubasa_media_cleanup_holds_pkey/); assert.match(sql,/PRIMARY KEY \(media_id, reason\)/); });
test('original story hold ON CONFLICT(media_id) is replaced with reason scoped upsert', () => { assert.match(sql,/CREATE OR REPLACE FUNCTION public\.basubasa_story_report_evidence_hold_v1/); assert.match(sql,/ON CONFLICT \(media_id, reason\)/); assert.doesNotMatch(sql,/ON CONFLICT\s*\(media_id\)\s*DO NOTHING/); });
test('late intake retains report and labels unconfirmed preservation', () => { assert.match(sql,/ADD COLUMN preservation_unconfirmed boolean NOT NULL DEFAULT false/); assert.match(sql,/IF seal_state IS DISTINCT FROM 'quarantined'/); assert.match(sql,/SET preservation_unconfirmed=true/); });
test('unsafe queue states cannot create misleading Story hold', () => { assert.match(sql,/cleanup_state IN \('tombstoned', 'retry', 'complete', 'uncertain'\)/); assert.match(sql,/RETURN NEW;\s*END IF;\s*\n\s*-- Before external I\/O/); });
test('closing Story report affects only its own reason', () => { assert.match(sql,/h\.reason='basubasa_story_report'/); assert.match(sql,/r\.status IN \('pending','reviewing'\)/); });
test('filed media identity and uncertainty cannot be rewritten', () => { assert.match(sql,/Filed Story report media identity is immutable/); assert.match(sql,/Story report preservation uncertainty is monotonic/); });
test('nonempty hold backfill is limited to open reports and safe states', () => { assert.match(sql,/SELECT DISTINCT r\.media_id/); assert.match(sql,/r\.status IN \('pending', 'reviewing'\)/); assert.match(sql,/s\.state='quarantined'/); });
test('no physical delete or migration installation commands', () => { assert.doesNotMatch(sql,/\b(?:DeleteObject|aws\s+s3|DROP\s+DATABASE|TRUNCATE|ALTER\s+SYSTEM)\b/i); assert.match(sql,/NO PHYSICAL R2 DELETION/); });
