'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const ROOT=path.join(__dirname,'..');
const PROPOSAL=fs.readFileSync(path.join(ROOT,'review_proposals/20261017_r2_journal_media_key_link_REVIEW_ONLY.sql'),'utf8');
const JOURNAL=fs.readFileSync(path.join(ROOT,'review_proposals/20261017_r2_upload_attempt_journal_REVIEW_ONLY.sql'),'utf8');
const LEDGER=fs.readFileSync(path.join(ROOT,'review_proposals/20261017_media_object_key_reservation_REVIEW_ONLY.sql'),'utf8');
const code=fs.readFileSync(path.join(ROOT,'review_proposals/r2UploadJournalDb_REVIEW_ONLY.cjs'),'utf8');
const uploader=fs.readFileSync(path.join(ROOT,'review_proposals/r2CreateOnlyJournalUpload_REVIEW_ONLY.cjs'),'utf8');

test('bridge stays review-only and cannot authorize remote deletion or grant roles',()=>{
  assert.match(PROPOSAL,/REVIEW ONLY: NOT AN APPROVED MIGRATION/);
  assert.match(PROPOSAL,/No R2 access, deletes, credentials, network calls/);
  const executable=PROPOSAL.split('\n').filter(line=>!line.trimStart().startsWith('--')).join('\n');
  assert.doesNotMatch(executable,/\bGRANT\s+|SECURITY DEFINER|DeleteObjectCommand|https?:\/\//i);
});
test('journal and media ledger contain separate key uniqueness constraints',()=>{
  assert.match(JOURNAL,/UNIQUE \(bucket_kind, object_key\)/);
  assert.match(LEDGER,/PRIMARY KEY \(storage_provider, object_key\)/);
  assert.match(PROPOSAL,/basubasa_r2_bucket_for_key_review_v1/);
});
test('bucket mapping rejects unsupported or ambiguous object-key prefixes',()=>{
  assert.match(PROPOSAL,/p_key LIKE 'reels\/%' THEN 'reels'/);
  assert.match(PROPOSAL,/p_key LIKE 'posts\/images\/%' THEN 'images'/);
  assert.match(PROPOSAL,/Journal key\/bucket identity is not canonical/);
  assert.match(PROPOSAL,/R2 media key has no approved bucket mapping/);
});
test('bridge refuses inconsistent pre-existing journal and ledger overlaps',()=>{
  assert.match(PROPOSAL,/Existing journal\/ledger history requires manual reconciliation/);
  assert.match(PROPOSAL,/l\.original_media_id=j\.media_id AND j\.state='attached'/);
  assert.match(PROPOSAL,/m\.owner_account_id=j\.owner_account_id/);
  assert.match(PROPOSAL,/m\.size_bytes=j\.expected_bytes/);
});
test('both independent writers use the same key-scoped PostgreSQL advisory lock',()=>{
  assert.match(PROPOSAL,/pg_advisory_xact_lock/);
  assert.match(PROPOSAL,/hashtextextended\('basubasa-r2-key-bridge-v1:' \|\| p_key, 0\)/);
  assert.match(PROPOSAL,/BEFORE INSERT ON public\.basubasa_r2_upload_attempts_review_v1/);
  assert.match(PROPOSAL,/BEFORE INSERT ON public\.media_assets/);
  assert.equal((PROPOSAL.match(/PERFORM public\.basubasa_r2_claim_lock_review_v1\(NEW\.object_key\)/g)||[]).length,2);
});
test('a journal created after a media key is historically reserved is rejected',()=>{
  assert.match(PROPOSAL,/l\.storage_provider='r2' AND l\.object_key=NEW\.object_key/);
  assert.match(PROPOSAL,/Existing media history already owns this R2 key/);
});
test('new R2 media requires verified matching journal id owner key bucket and length',()=>{
  for(const pattern of [/j\.media_id=NEW\.id/,/j\.owner_account_id=NEW\.owner_account_id/,/j\.expected_bytes=NEW\.size_bytes/,/j\.object_key=NEW\.object_key/,/j\.state='verified'/,/FOR UPDATE/])
    assert.match(PROPOSAL,pattern);
  assert.match(PROPOSAL,/New R2 media lacks a verified matching upload journal/);
});
test('non-R2 media is not required to create an R2 journal',()=>{
  assert.equal((PROPOSAL.match(/IF NEW\.storage_provider <> 'r2' THEN RETURN (?:NEW|NULL); END IF;/g)||[]).length,2);
});
test('direct state update cannot forge an attached receipt without ledger and media',()=>{
  assert.match(PROPOSAL,/BEFORE UPDATE OF state ON public\.basubasa_r2_upload_attempts_review_v1/);
  assert.match(PROPOSAL,/l\.original_media_id=m\.id/);
  assert.match(PROPOSAL,/Attached journal lacks matching media and historical key/);
});
test('media row must join attached journal in the same committing transaction',()=>{
  assert.match(PROPOSAL,/CREATE CONSTRAINT TRIGGER basubasa_r2_media_commit_attach_fence_review_v1/);
  assert.match(PROPOSAL,/DEFERRABLE INITIALLY DEFERRED/);
  assert.match(PROPOSAL,/j\.state='attached'/);
  assert.match(PROPOSAL,/must commit atomically/);
});
test('journal DB adapter deliberately still needs caller transaction, no active route switch',()=>{
  assert.match(code,/confirmAttachedInTransaction\(client, attemptId, mediaId\)/);
  assert.match(code,/UPDATE \$\{TABLE\} AS j SET state='attached'/);
  assert.match(uploader,/Journal commits MUST precede PutObject/);
  assert.match(uploader,/await journal\.markPossiblyWritten\(attempt\.attemptId\)/);
  for(const f of ['backend/routes/media.js','backend/routes/reels.js','backend/routes/storyVideoUploads.js','backend/services/r2Mirror.js'])
    assert.doesNotMatch(fs.readFileSync(path.join(ROOT,f),'utf8'),/r2_journal_media_key_link|r2CreateOnlyJournalUpload_REVIEW_ONLY/);
});
