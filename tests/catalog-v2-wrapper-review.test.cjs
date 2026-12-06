'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const root=path.join(__dirname,'..');
const read=p=>fs.readFileSync(path.join(root,p));
const source=read('tools/collect_disposable_catalog_v2_REVIEW_ONLY.py').toString();
test('V2 wrapper pins exact SQL and preflight bytes',()=>{
  for(const file of ['review_proposals/video_attachment_catalog_v2_READ_ONLY.sql','tools/disposable_catalog_preflight.py'])
    assert.ok(source.includes(crypto.createHash('sha256').update(read(file)).digest('hex')));
});
test('new approval required before preflight import or any command',()=>{
  const approval=source.indexOf("if sys.argv[1:] != ['--separately-approved-v2-read-only-collection']");
  const pin=source.indexOf("raise RuntimeError('PREFLIGHT_HASH_MISMATCH')");
  const imported=source.indexOf('import disposable_catalog_preflight as guard');
  assert.ok(approval>0 && approval<pin && pin<imported);
  assert.doesNotMatch(source,/--approved-pinned-read-only-collection/);
});
test('separate exclusive outputs preserve original collection',()=>{
  assert.match(source,/VIDEO_ATTACHMENT_CATALOG_V2_COLLECTED_20261019.json/);
  assert.match(source,/VIDEO_ATTACHMENT_CATALOG_V2_COLLECTION_20261019.json/);
  assert.match(source,/OUTPUT.open\('xb'\)/);assert.match(source,/PROVENANCE.open\('x'\)/);
  assert.match(source,/OUTPUT_EXISTS_REFUSING_REPEAT/);
});
test('target, readonly connections and PID-bound shutdown retained',()=>{
  assert.match(source,/7697476105052769041/);assert.match(source,/default_transaction_read_only=on/);
  assert.match(source,/PGPASSFILE.*\/dev\/null/);assert.match(source,/PID_CHANGED_REFUSING_STOP/);
  assert.match(source,/STARTED_INSTANCE_STOPPED_DATA_PRESERVED/);
  assert.match(source,/'independently_reviewed': False/);
});
