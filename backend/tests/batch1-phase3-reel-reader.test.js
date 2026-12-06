"use strict";
// Offline source/pure-helper tests only. No database, no network. These do not
// prove PostgreSQL syntax, trigger enforcement, locking or end-to-end behavior.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { identityPolicy, IDENTITY_SCHEMA_READY, IDENTITY_WRITERS_READY } = require("../services/identitySchemaReadiness");

const base = path.resolve(__dirname, "..");
const reels = fs.readFileSync(path.join(base, "routes/reels.js"), "utf8");

test("source fences remain closed", () => {
    assert.equal(IDENTITY_SCHEMA_READY, false);
    assert.equal(IDENTITY_WRITERS_READY, false);
});

test("closed policy: Reel comment reader is the legacy alias-only condition, no new columns", () => {
    const p = identityPolicy(false);
    assert.equal(p.reelCommentMode, "NULL::text");
    assert.doesNotMatch(p.reelCommentReader, /author_mode/);
    assert.match(p.reelCommentReader, /aa\.context_id = rc\.reel_id/);
    assert.match(p.reelCommentReader, /\^anon_\[0-9a-f\]\{8\}\$/);
    assert.doesNotMatch(p.reelComment, /author_mode/);
});

test("ready policy: explicit mode decides; normal requires null alias, normal account and profile", () => {
    const p = identityPolicy(true);
    assert.equal(p.reelCommentMode, "rc.author_mode");
    const r = p.reelCommentReader;
    assert.match(r, /rc\.author_mode = 'anonymous' AND aa\.account_id = rc\.account_id/);
    assert.match(r, /rc\.author_mode = 'normal' AND rc\.anonymous_alias_id IS NULL/);
    assert.match(r, /a\.account_type = 'normal' AND np\.account_id IS NOT NULL/);
    // A NULL (unclassified) mode satisfies neither branch => quarantined.
    assert.doesNotMatch(r, /author_mode IS NULL/);
    assert.match(p.reelComment, /rc\.author_mode = 'anonymous'/);
    assert.match(p.reelComment, /context_id = rc\.reel_id/);
});

test("reels.js reader uses policy fragments and no hard-coded NULL identity mode", () => {
    assert.match(reels, /\$\{postIdentity\.policy\.reelCommentReader\}/);
    assert.match(reels, /\$\{postIdentity\.policy\.reelCommentMode\} AS identity_mode/);
    assert.doesNotMatch(reels, /NULL::text AS identity_mode/);
    // JS filter admits a mode-less row only via the old alias validation.
    assert.match(reels, /comment\.identity_mode === "normal" \|\| comment\.alias_context_valid === true\) && postIdentity\.publicAuthor\(comment\) !== null/);
});

test("Reel reply parent identity check exists only behind the schema fence", () => {
    const i = reels.indexOf("if (postIdentity.IDENTITY_SCHEMA_READY) {\r\n                    const parentIdentity");
    const j = i >= 0 ? i : reels.indexOf("if (postIdentity.IDENTITY_SCHEMA_READY) {\n                    const parentIdentity");
    assert.ok(j > 0, "parent identity block present");
    const block = reels.slice(j, j + 520);
    assert.match(block, /policy\.reelComment\}/);
    assert.match(block, /rc\.reel_id = \$2/);
    assert.match(block, /Invalid parent comment/);
});

test("Reel comment writer still requires schema readiness for named comments and uses allowlisted helper", () => {
    assert.match(reels, /commentMode === "normal" && !postIdentity\.IDENTITY_SCHEMA_READY/);
    assert.match(reels, /identityInsert\(\s*"reelComment", commentMode/);
    assert.equal((reels.match(/identityInsert\(\s*"notification"/g) || []).length, 2);
});
