"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const root = path.resolve(__dirname, "..");
const sqlPath = path.join(root,"review_proposals/20261017_media_seal_attachment_admission_REVIEW_ONLY.sql");
const sql = fs.readFileSync(sqlPath,"utf8");
const legacy = fs.readFileSync(path.join(root,"backend/services/mediaCleanupObjectRemover.js"),"utf8");
const lease = fs.readFileSync(path.join(root,"backend/services/mediaDeletionLeaseProtocol.js"),"utf8");

test("draft is review-only and not installed as a migration", () => {
  assert.match(sql,/REVIEW ONLY\. NOT A MIGRATION/);
  assert.match(sql,/NOT sufficient to authorize physical deletion/);
  assert.equal(fs.existsSync(path.join(root,"backend/migrations",path.basename(sqlPath))),false);
  assert.doesNotMatch(sql,/^\s*GRANT\s+/im);
  assert.doesNotMatch(sql,/^\s*DROP\s+/im);
});
test("attachment triggers cover direct post/story/reel/avatar/upload media references", () => {
  const expectations = [
    ["posts","media_id"],["normal_profiles","avatar_media_id"],
    ["stories","media_id"],["reels","video_media_id, thumbnail_media_id"],
    ["story_video_uploads","media_id"]
  ];
  for (const [table,columns] of expectations) {
    assert.ok(sql.includes(`BEFORE INSERT OR UPDATE OF ${columns} ON public.${table}`), `${table} missing`);
  }
});
test("Story-highlight link insertion has an independent seal guard", () => {
  assert.match(sql,/BEFORE INSERT OR UPDATE OF story_id ON public\.story_highlight_items/);
  assert.match(sql,/SELECT s\.media_id INTO v_media[\s\S]*FOR SHARE/);
});
test("attachment check and future sealer share the media row-lock boundary", () => {
  assert.match(sql,/WHERE m\.id = v_media FOR SHARE/);
  assert.match(sql,/media_assets FOR UPDATE before any attachment-closure recheck/);
  assert.match(sql,/SELECT DISTINCT x FROM unnest\(v_ids\) AS t\(x\) ORDER BY x/);
  assert.match(sql,/basubasa_media_deletion_seals_v1/);
});
test("legal reporting and rights evidence are not rejected by an attachment trigger", () => {
  for (const table of ["basubasa_copyright_cases","basubasa_reel_audio_cases","basubasa_story_reports","basubasa_media_cleanup_holds"]) {
    assert.doesNotMatch(sql,new RegExp(`BEFORE INSERT OR UPDATE[^;]*ON public\\.${table}\\b`));
  }
  assert.match(sql,/quarantining active claims/);
});
test("object-key reuse and sealing closure are explicitly still blockers", () => {
  assert.match(sql,/object-key reservation/);
  assert.match(sql,/media key reuse/);
  assert.match(sql,/rights writers coordinated/);
});
test("legacy storage I/O remains source-fenced, regardless of draft guard", () => {
  assert.match(legacy,/error\.code = "MEDIA_LEASE_PROTOCOL_UNACCEPTED";\s*throw error;/);
  assert.match(lease,/never authorizes object I\/O/);
});
