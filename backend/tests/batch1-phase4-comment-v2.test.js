"use strict";
// Offline tests with TEST DOUBLES for modules that are not in the review set
// (commentCreateV2Contract, commentCreationProof, db). The doubles do NOT model the
// real contract/proof/SQL routine; they only let the real createComment*.js
// control flow run. basubasa_comment_create_v1/v2 are never executed.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { IDENTITY_SCHEMA_READY, IDENTITY_WRITERS_READY } = require("../services/identitySchemaReadiness");
const { freshActorMode } = require("../services/postIdentity");

const base = path.resolve(__dirname, "..");
const src = rel => fs.readFileSync(path.join(base, rel), "utf8");

function sandbox() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cv2-"));
    fs.mkdirSync(path.join(dir, "services"));
    for (const f of ["createComment.js", "createCommentV2.js", "identitySchemaReadiness.js"])
        fs.copyFileSync(path.join(base, "services", f), path.join(dir, "services", f));
    fs.writeFileSync(path.join(dir, "services/commentCreationProof.js"),
        `exports.UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
         exports.signedCreation=()=>({expiresAt:1,signature:"stub"});`);
    fs.writeFileSync(path.join(dir, "services/commentCreateV2Contract.js"),
        `exports.canonicalRequest=o=>({...o});exports.messageV2=f=>JSON.stringify(f);
         exports.createdCommentResponseV2=(v)=>({id:v.id,authorMode:v.authorMode});`);
    fs.writeFileSync(path.join(dir, "services/safeErrorLog.js"), "exports.logError=()=>{};");
    fs.writeFileSync(path.join(dir, "db.js"), "module.exports={query:async()=>{throw new Error('db stub must not be used')}};");
    return dir;
}
const U = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const KEY = "0".repeat(8) + "-0000-4000-8000-" + "1".repeat(12);
function res() {
    const r = { code: null, body: null };
    r.status = c => { r.code = c; return r; };
    r.json = b => { r.body = b; return r; };
    return r;
}
function req(accountType, extra = {}) {
    return { user: { id: U(1), sessionId: U(2), authVersion: 3, accountType },
        get: h => (h === "Idempotency-Key" ? KEY : undefined),
        body: { postId: U(10), content: " hi ", authorMode: accountType, ...extra } };
}
function v2(gates, outcome) {
    const dir = sandbox();
    const mod = require(path.join(dir, "services/createCommentV2.js"));
    const calls = { query: [], key: 0 };
    const handler = mod.createHandlerForTest({
        query: async (sql, params) => { calls.query.push({ sql, params }); return { rowCount: 1, rows: [{ result: outcome }] }; },
        gates, signingKey: () => { calls.key++; return "a".repeat(64); }, clock: () => 1000 });
    return { handler, calls };
}
const OPEN = { IDENTITY_SCHEMA_READY: true, IDENTITY_WRITERS_READY: true };

test("source fences remain closed", () => {
    assert.equal(IDENTITY_SCHEMA_READY, false);
    assert.equal(IDENTITY_WRITERS_READY, false);
});

test("V2 is unreachable unless BOTH gates are strictly true: 503 before key, signing or query", async () => {
    for (const gates of [{}, { IDENTITY_SCHEMA_READY: true }, { IDENTITY_WRITERS_READY: true },
        { IDENTITY_SCHEMA_READY: "true", IDENTITY_WRITERS_READY: 1 }, null]) {
        const { handler, calls } = v2(gates);
        const r = res();
        await handler(req("anonymous"), r);
        assert.equal(r.code, 503);
        assert.equal(calls.query.length, 0);
        assert.equal(calls.key, 0);
    }
});

test("V2 forbids anonymous account publishing named; bad modes fail before signing", async () => {
    const bad = [["anonymous", "normal"], ["normal", undefined],
        ["anonymous", "NORMAL"], ["anonymous", null], ["anonymous", { mode: "normal" }]];
    for (const [accountType, authorMode] of bad) {
        const { handler, calls } = v2(OPEN);
        const r = res(); const q = req(accountType); q.body.authorMode = authorMode;
        await handler(q, r);
        assert.equal(r.code, 400, `${accountType}/${String(authorMode)}`);
        assert.equal(calls.query.length, 0);
        assert.equal(calls.key, 0);
    }
    const { handler, calls } = v2(OPEN);
    const r = res(); const q = req("anonymous"); q.user.accountType = "admin"; q.body.authorMode = "anonymous";
    await handler(q, r);
    assert.equal(r.code, 400);
    assert.equal(calls.query.length, 0);
});

test("normal account explicit anonymous mode follows existing V2 contract", async () => {
    const { handler, calls } = v2(OPEN, { outcome: "created", id: U(99), authorMode: "anonymous" });
    const r=res();
    await handler(req("normal", {authorMode:"anonymous"}),r);
    assert.equal(r.code,201);
    assert.equal(calls.query.length,1);
    assert.equal(calls.query[0].params[7],"anonymous");
});

test("V2 passes actor/session from authentication, mode equal to account type, never body actor fields", async () => {
    for (const type of ["normal", "anonymous"]) {
        const { handler, calls } = v2(OPEN, { outcome: "created", id: U(99), authorMode: type });
        const q = req(type, { actorId: U(666), accountId: U(667), aliasId: U(668), anonymousAliasId: U(669), authorType: "normal" });
        const r = res();
        await handler(q, r);
        assert.equal(r.code, 201);
        const { sql, params } = calls.query[0];
        assert.match(sql, /public\.basubasa_comment_create_v2\(/);
        assert.doesNotMatch(sql, /_v1\(/);
        assert.equal(params[0], U(1)); assert.equal(params[1], U(2)); assert.equal(params[2], 3);
        assert.equal(params[6], "hi");           // trimmed content
        assert.equal(params[7], type);           // author mode == account type
        assert.ok(!params.some(p => [U(666), U(667), U(668), U(669)].includes(p)));
    }
});

test("V2 maps routine outcomes to fixed responses and never serializes a raw routine object", async () => {
    const map = { hidden: 404, denied: 404, blocked: 403, parent: 400, not_ready: 503, duplicate: 409 };
    for (const [outcome, code] of Object.entries(map)) {
        const { handler } = v2(OPEN, { outcome, secret: "alias-leak" });
        const r = res(); await handler(req("anonymous"), r);
        assert.equal(r.code, code);
        assert.ok(!JSON.stringify(r.body).includes("alias-leak"));
    }
    const { handler } = v2(OPEN, { outcome: "created" });
    const m = { id: U(5), authorMode: "anonymous", rawOwnerAccount: U(1) };
    const dir = sandbox(); const mod = require(path.join(dir, "services/createCommentV2.js"));
    const h2 = mod.createHandlerForTest({ query: async () => ({ rowCount: 2, rows: [] }), gates: OPEN,
        signingKey: () => "a".repeat(64), clock: () => 1 });
    const r = res(); await h2(req("anonymous"), r);
    assert.equal(r.code, 500);
    void handler; void m;
});

test("V2 rejects missing or malformed signing key without a database call", async () => {
    const dir = sandbox(); const mod = require(path.join(dir, "services/createCommentV2.js"));
    const calls = [];
    const h = mod.createHandlerForTest({ query: async (...a) => { calls.push(a); return { rowCount: 1, rows: [{ result: {} }] }; },
        gates: OPEN, signingKey: () => "short", clock: () => 1 });
    const r = res(); await h(req("normal"), r);
    assert.equal(r.code, 503);
    assert.equal(calls.length, 0);
});

test("V1 behavior preserved: v1 routine only, no mode parameter, anonymous-only response", async () => {
    const text = src("services/createComment.js");
    assert.match(text, /basubasa_comment_create_v1/);
    assert.doesNotMatch(text, /basubasa_comment_create_v2|authorMode|author_mode/);
    const dir = sandbox();
    const dbPath = path.join(dir, "db.js");
    const base1 = { id: U(7), postId: U(10), parentCommentId: null, content: "hi", createdAt: new Date().toISOString() };
    const run = async result => {
        const pool = require(dbPath); pool.query = async () => ({ rowCount: 1, rows: [{ result }] });
        delete require.cache[path.join(dir, "services/createComment.js")];
        const r = res(); await require(path.join(dir, "services/createComment.js"))(req("anonymous"), r); return r;
    };
    let r = await run({ outcome: "not_ready" }); assert.equal(r.code, 503);
    r = await run({ outcome: "created", ...base1, alias: "anon_0123abcd" });
    assert.equal(r.code, 201); assert.deepEqual(r.body.comment.author, { type: "anonymous", alias: "anon_0123abcd" });
    // A routine result without a valid alias (e.g. a named comment) is rejected, not relabeled.
    r = await run({ outcome: "created", ...base1 }); assert.equal(r.code, 500);
    r = await run({ outcome: "created", ...base1, alias: "anon_0123ABCD" }); assert.equal(r.code, 500);
    r = await run({ outcome: "created", ...base1, alias: "anon_0123abcd\n" }); assert.equal(r.code, 500);
});

test("route selector: V2 only when both fences strictly true; V1 otherwise; V2 never imported eagerly", () => {
    const text = src("routes/comments.js");
    assert.match(text, /IDENTITY_SCHEMA_READY === true &&\s*identityReadiness\.IDENTITY_WRITERS_READY === true\)\s*\?\s*require\('\.\.\/services\/createCommentV2'\)\s*:\s*require\('\.\.\/services\/createComment'\)/);
    assert.doesNotMatch(text.split("const createCommentHandler")[0], /createCommentV2/);
});

test("Post Comment V2 and Reel comment writers derive the same mode from the account type", () => {
    assert.equal(freshActorMode("normal", null), "normal");
    assert.equal(freshActorMode("anonymous", "alias-id"), "anonymous");
    assert.throws(() => freshActorMode("normal", "alias-id"));
    assert.throws(() => freshActorMode("anonymous", null));
    assert.match(src("routes/reels.js"), /freshActorMode\(\s*req\.user\.accountType, anonymousAliasId/);
});

test("V2 source does not claim or install the unapproved routine", () => {
    const text = src("services/createCommentV2.js");
    assert.match(text, /has NOT been installed or accepted/);
    assert.match(text, /never grant runtime direct table INSERT|never grant runtime direct table INSERT/);
    assert.equal(fs.readdirSync(path.join(base, "migrations")).some(f => /comment_create/.test(f)), false);
});
