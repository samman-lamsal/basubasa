'use strict';
const assert=require('node:assert/strict');
const test=require('node:test');
const fs=require('node:fs');
const path=require('node:path');
const root=path.resolve(__dirname,'..');
const sql=fs.readFileSync(path.join(root,'review_proposals/20261017_late_rights_evidence_quarantine_REVIEW_ONLY.sql'),'utf8');
function expect(pattern){assert.match(sql,pattern)}
test('quarantine proposal remains review-only, outside backend migrations',()=>{
  assert.equal(fs.existsSync(path.join(root,'backend/migrations/20261017_late_rights_evidence_quarantine_REVIEW_ONLY.sql')),false);
  expect(/REVIEW ONLY \/ SCRATCH DATABASES ONLY/i);
});
test('quarantine proposal commits atomically with rights evidence',()=>{
  expect(/BEGIN;/); expect(/COMMIT;/);
  expect(/BEFORE INSERT OR UPDATE OF media_id, secondary_media_id/);
  expect(/BEFORE INSERT OR UPDATE OF source_video_media_id, muted_video_media_id/);
  expect(/BEFORE INSERT OR UPDATE OF media_id\s+ON public\.basubasa_story_reports/);
});
test('trigger only covers supported evidence writers and refuses all others',()=>{
  for (const table of ['basubasa_copyright_cases','basubasa_reel_audio_cases','basubasa_story_reports']) expect(new RegExp(`TG_TABLE_NAME = '${table}'`));
  expect(/Unsupported evidence writer/);
  expect(/TG_TABLE_SCHEMA <> 'public'/);
});
test('media references are sorted, unique and locked through transaction',()=>{
  expect(/SELECT DISTINCT media_id/);expect(/array_agg\(media_id ORDER BY media_id\)/);
  expect(/FROM public\.media_assets\s+WHERE id = media_ref FOR SHARE/);
});
test('sealed media transitions only to quarantined in evidence transaction',()=>{
  expect(/UPDATE public\.basubasa_media_deletion_seals_v1\s+SET state = 'quarantined'/);
  expect(/WHERE media_id = media_ref AND state = 'sealed'/);
  expect(/FROM public\.basubasa_media_deletion_seals_v1\s+WHERE media_id = media_ref FOR UPDATE/);
});
test('deleting/deleted media cannot claim retained evidence',()=>{
  expect(/observed_state IN \('deleting','deleted','uncertain'\)/);expect(/ERRCODE = '55000'/);
});
test('quarantine never triggers storage mutation or media-row deletion',()=>{
  assert.doesNotMatch(sql,/DELETE FROM public\.media_assets|\bunlink\(|deleteObject|DROP TABLE/i);
  expect(/No GRANTs/);expect(/REVOKE ALL ON FUNCTION public\.basubasa_late_rights_quarantine_v1\(\) FROM PUBLIC/);
});
test('quarantine not a replacement for persistent evidence intake and object recovery',()=>{
  expect(/metadata-only complaint intake/);
  expect(/external object deletion is not transactional/);
  expect(/Other\s+-- evidence\/safety writers are NOT covered/);
});
