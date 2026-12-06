"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { transitionReadiness, REQUIRED_CHECKS } = require("../services/identityTransition");
const V = require("../services/identityReadinessVerifier");
const { IDENTITY_SCHEMA_READY, IDENTITY_WRITERS_READY } = require("../services/identitySchemaReadiness");

const D = "a".repeat(64);
const allTrue = () => Object.fromEntries(REQUIRED_CHECKS.map(k => [k, true]));
const COLS = () => [["posts", "posting_mode"], ["comments", "author_mode"], ["reel_comments", "author_mode"], ["notifications", "actor_mode"]]
    .map(([t, c]) => ({ table_name: t, column_name: c, not_null: false, has_default: false }));
const TRIGS = () => [
    { trigger_name: "basubasa_post_identity_guard", table_name: "posts", enabled: "O", trigger_type: 23 },
    { trigger_name: "basubasa_alias_identity_guard", table_name: "anonymous_aliases", enabled: "O", trigger_type: 23 }];
const client = (cols, trigs) => ({ async query(sql) {
    if (/pg_attribute/.test(sql)) return { rows: cols, rowCount: cols.length };
    if (/pg_trigger/.test(sql)) return { rows: trigs, rowCount: trigs.length };
    if (/pg_proc/.test(sql)) return { rows: [{ routine_name: "basubasa_comment_create_v1" }, { routine_name: "basubasa_comment_create_v1" }], rowCount: 2 };
    throw new Error("unexpected query");
} });
function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "idv-"));
    for (const rel of [...V.IDENTITY_SOURCE_FILES, "migrations/20261015_batch1_identity_expand.sql"]) {
        fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        fs.writeFileSync(path.join(root, rel), `// ${rel}\n`);
    }
    return root;
}

test("source fences remain closed", () => {
    assert.equal(IDENTITY_SCHEMA_READY, false);
    assert.equal(IDENTITY_WRITERS_READY, false);
});

test("transition rejects all-zero and malformed digests", () => {
    const z = "0".repeat(64);
    const r = transitionReadiness({ version: "batch1-identity-v1", sourceSHA256: z, schemaSHA256: z, classificationSHA256: null, checks: allTrue() });
    assert.equal(r.readyForCutoverReview, false);
    assert.deepEqual([...r.blockers], ["sourceSHA256", "schemaSHA256", "classificationSHA256"]);
    const ok = transitionReadiness({ version: "batch1-identity-v1", sourceSHA256: D, schemaSHA256: D, classificationSHA256: D, checks: allTrue() });
    assert.equal(ok.readyForCutoverReview, true);
    assert.equal(ok.mixedModeAllowed, false);
});

test("transition ignores inherited check values", () => {
    const checks = Object.create(allTrue());
    const r = transitionReadiness({ version: "batch1-identity-v1", sourceSHA256: D, schemaSHA256: D, classificationSHA256: D, checks });
    assert.equal(r.readyForCutoverReview, false);
    assert.equal(r.blockers.length, REQUIRED_CHECKS.length);
});

test("unreadable files yield null digests, never zeros", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "idv-empty-"));
    assert.deepEqual(V.computeSourceHashes(root), { sourceSHA256: null, schemaSHA256: null, classificationSHA256: null });
    const rep = await V.assessReadiness(null, root);
    for (const k of ["sourceSHA256", "schemaSHA256", "classificationSHA256"]) assert.ok(rep.remainingBlockers.includes(k));
});

test("source digest changes with any identity file; classification needs explicit safe path", () => {
    const root = fixture();
    const a = V.computeSourceHashes(root);
    assert.match(a.sourceSHA256, /^[0-9a-f]{64}$/);
    assert.equal(a.classificationSHA256, null);
    fs.appendFileSync(path.join(root, "routes/reactions.js"), "x");
    assert.notEqual(V.computeSourceHashes(root).sourceSHA256, a.sourceSHA256);
    assert.equal(V.computeSourceHashes(root, { classificationPath: "../outside.sql" }).classificationSHA256, null);
});

test("symlinked source is refused", { skip: process.platform === "win32" }, () => {
    const root = fixture();
    const target = path.join(root, "routes/reels.js");
    fs.rmSync(target); fs.symlinkSync(path.join(root, "routes/posts.js"), target);
    assert.equal(V.computeSourceHashes(root).sourceSHA256, null);
});

test("perfect catalog + full fixture still not ready; only columnsVerified is promoted", async () => {
    const rep = await V.assessReadiness(client(COLS(), TRIGS()), fixture());
    assert.equal(rep.readyForCutoverReview, false);
    assert.ok(!rep.remainingBlockers.includes("columnsVerified"));
    for (const k of ["postGuardVerified", "readersVerified", "writerInventoryComplete", "rolesVerified", "independentReviewApproved"])
        assert.ok(rep.remainingBlockers.includes(k), k);
    assert.equal(rep.databaseVerified, false);
    assert.equal(rep.staticWritersVerified, false);
    assert.equal(rep.identitySchemaReadyFlag, false);
    assert.equal(rep.identityWritersReadyFlag, false);
});

test("column defaults or missing columns fail columnsVerified", async () => {
    const withDefault = COLS(); withDefault[0].has_default = true;
    assert.equal((await V.verifyCatalogReadiness(client(withDefault, TRIGS()))).columnsVerified, false);
    assert.equal((await V.verifyCatalogReadiness(client(COLS().slice(1), TRIGS()))).columnsVerified, false);
});

test("guard shape: wrong table, disabled, or non-INSERT/UPDATE fails", async () => {
    const t1 = TRIGS(); t1[0].table_name = "comments";
    const t2 = TRIGS(); t2[1].enabled = "D";
    const t3 = TRIGS(); t3[0].trigger_type = 3; // row+before only
    for (const t of [t1, t2, t3]) assert.equal((await V.verifyCatalogReadiness(client(COLS(), t))).guardsInstalled, false);
    assert.equal((await V.verifyCatalogReadiness(client(COLS(), TRIGS()))).guardsInstalled, true);
    assert.equal((await V.verifyCatalogReadiness(client(COLS(), [TRIGS()[0], TRIGS()[0]]))).guardsInstalled, false);
});

test("DB errors expose a code only, never message text", async () => {
    const bad = { async query() { const e = new Error("failed postgres://user:secret@host/db"); e.code = "42501"; throw e; } };
    const rep = await V.assessReadiness(bad, fixture());
    assert.equal(rep.catalogSignals.error, "42501");
    assert.ok(!JSON.stringify(rep).includes("secret"));
    const odd = { async query() { const e = new Error("x"); e.code = "connect to postgres://secret"; throw e; } };
    assert.equal((await V.verifyCatalogReadiness(odd)).error, "QUERY_FAILED");
});

test("static grep signals never promote checks (actual writer layout)", async () => {
    const root = fixture();
    const w = (rel, txt) => fs.writeFileSync(path.join(root, rel), txt);
    w("routes/posts.js", 'identityInsert("post", x)');
    w("routes/reels.js", 'identityInsert(\n "reelComment", m); identityInsert("notification", m)');
    w("routes/reactions.js", 'identityInsert("notification", m)');
    w("routes/follows.js", 'identityInsert("notification", "normal")');
    w("routes/notifications.js", "policy.notificationMode");
    w("services/createCommentV2.js", "SELECT public.basubasa_comment_create_v2($1) /* authorMode */");
    w("migrations/20261015_batch1_identity_expand.sql", "ALTER TABLE public.reel_comments ADD COLUMN author_mode varchar(10);");
    const sig = V.verifyStaticIdentityWriters(root);
    assert.equal(sig.reelCommentWritersPersistModes, true); // matches the real "public." qualified draft
    w("migrations/20261015_batch1_identity_expand.sql", "-- no reel column");
    assert.equal(V.verifyStaticIdentityWriters(root).reelCommentWritersPersistModes, false);
    w("migrations/20261015_batch1_identity_expand.sql", "ALTER TABLE reel_comments ADD COLUMN author_mode varchar(10);");
    const sig2 = V.verifyStaticIdentityWriters(root);
    assert.deepEqual(sig2, { writerInventoryComplete: true, allWritersPersistModes: true, reelCommentWritersPersistModes: true,
        commentModeDbPersistenceUnverified: true });
    const rep = await V.assessReadiness(null, root);
    for (const k of ["writerInventoryComplete", "allWritersPersistModes", "reelCommentWritersPersistModes"])
        assert.ok(rep.remainingBlockers.includes(k), k);
});

test("catalog reports comment routine presence only, deduplicated, never as a check", async () => {
    const rep = await V.assessReadiness(client(COLS(), TRIGS()), fixture());
    assert.deepEqual(rep.catalogSignals.commentRoutinesPresent, ["basubasa_comment_create_v1"]);
    assert.ok(rep.remainingBlockers.includes("commentGuardVerified"));
});

test("comment writer is not inferred from routes/comments.js", () => {
    const root = fixture();
    fs.writeFileSync(path.join(root, "routes/comments.js"), 'postIdentity.identityInsert("comment", m)');
    fs.rmSync(path.join(root, "services/createCommentV2.js"));
    const sig = V.verifyStaticIdentityWriters(root);
    assert.equal(sig.writerInventoryComplete, false);
    assert.equal(V.computeSourceHashes(root).sourceSHA256, null);
});

// A linked directory must never turn an out-of-root file into trusted evidence.
test("classification digest rejects a symlinked ancestor directory", { skip: process.platform === "win32" }, () => {
    const root = fixture();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "idv-external-"));
    try {
        fs.writeFileSync(path.join(outside, "classification.sql"), "synthetic evidence only");
        fs.symlinkSync(outside, path.join(root, "linked"), "dir");
        assert.equal(V.computeSourceHashes(root, {classificationPath: "linked/classification.sql"}).classificationSHA256, null);
    } finally {
        fs.rmSync(root,{recursive:true,force:true});
        fs.rmSync(outside,{recursive:true,force:true});
    }
});
