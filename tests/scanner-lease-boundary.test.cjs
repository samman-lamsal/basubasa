'use strict';
// Contract tests exercise the exact four SQL call sites without a database.
// A passing test does not establish PG privilege / RLS behavior.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const base = path.resolve(__dirname, '..', 'backend', 'services');
function sqlBlock(source, anchor) {
  const start = source.indexOf(anchor);
  assert.ok(start >= 0, `Missing ${anchor}`);
  const tick = source.indexOf('`', start + anchor.length);
  assert.ok(tick >= 0, 'Missing opening SQL template');
  const end = source.indexOf('`', tick + 1);
  assert.ok(end >= 0, 'Missing closing SQL template');
  return source.slice(tick + 1, end);
}
const cases = [
  ['mediaSafetyWorker.js', 'const deferred = await db.query(', 'image quota deferral'],
  ['mediaSafetyWorker.js', 'const failureUpdate = await db.query(', 'image scanner failure'],
  ['mediaSafetyVideoWorker.js', 'const deferred = await updateClaim(job,', 'video quota deferral'],
  ['mediaSafetyVideoWorker.js', 'const failed = await updateClaim(job,', 'video scanner failure'],
];
for (const [filename, anchor, label] of cases) {
  test(label + ' refuses expired processing lease', () => {
    const source = fs.readFileSync(path.join(base, filename), 'utf8');
    const sql = sqlBlock(source, anchor);
    assert.match(sql, /WHERE\s+media_id\s*=\s*\$1\s+AND\s+status\s*=\s*'processing'/);
    assert.match(sql, /AND\s+(?:date_trunc\('milliseconds',\s*lease_expires_at\)|lease_expires_at)\s*=\s*\$2(?:::timestamptz)?/);
    assert.match(sql, /AND\s+lease_expires_at\s*>\s*clock_timestamp\(\)/,
      'Expired job can still be modified without a time fence');
  });
}
