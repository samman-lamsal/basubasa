"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const base = path.resolve(__dirname, "..");
const source = fs.readFileSync(path.join(base, "services/postIdentity.js"), "utf8");
const readinessSource = fs.readFileSync(path.join(base, "services/identitySchemaReadiness.js"), "utf8");

function loadWithFences(readerReady, writerReady) {
    const mod = { exports: {} };
    const loader = new vm.Script(`(function(require,module,exports) { ${source}\n })`, { filename: "postIdentity.js" });
    const functionObject = loader.runInNewContext({});
    function mockRequire(request) {
        if (request === "./identitySchemaReadiness") {
            return { IDENTITY_SCHEMA_READY: readerReady, IDENTITY_WRITERS_READY: writerReady, identityPolicy: () => ({
                post: "safe_post", comment: "safe_comment", notification: "safe_notification"
            }) };
        }
        throw new Error("Unexpected import: " + request);
    }
    functionObject(mockRequire, mod, mod.exports);
    return mod.exports;
}

test("both shipping release fences remain closed", () => {
    assert.match(readinessSource, /const IDENTITY_WRITERS_READY = false;/);
    assert.doesNotMatch(readinessSource, /process\.env|req\.|globalThis/);
    const actual = require("../services/identitySchemaReadiness");
    const publicGate = require("../services/identitySchemaReadiness");
    assert.equal(actual.IDENTITY_WRITERS_READY, false);
    assert.equal(publicGate.IDENTITY_SCHEMA_READY, false);
});

test("legacy insert SQL unchanged with both fences closed", () => {
    const helpers = loadWithFences(false, false);
    for (const [kind, mode] of [["post", "normal"], ["comment", "anonymous"],
        ["reelComment", "normal"], ["notification", "anonymous"]]) {
        assert.equal(helpers.identityInsert(kind, mode).column, "");
        assert.equal(helpers.identityInsert(kind, mode).value, "");
    }
});

test("writer-only staging activation persists all four classified identities", () => {
    const helpers = loadWithFences(false, true);
    const names = { post: "posting_mode", comment: "author_mode",
        reelComment: "author_mode", notification: "actor_mode" };
    for (const [kind, column] of Object.entries(names)) {
        for (const mode of ["normal", "anonymous"]) {
            assert.equal(helpers.identityInsert(kind, mode).column, `, ${column}`);
            assert.equal(helpers.identityInsert(kind, mode).value, `, '${mode}'`);
        }
    }
    assert.equal(helpers.IDENTITY_SCHEMA_READY, false,
        "Writer preparation must not turn on identity readers");
});

test("final reader state retains mode-writing compatibility", () => {
    const helpers = loadWithFences(true, false);
    assert.equal(helpers.identityInsert("post", "normal").column, ", posting_mode");
});

test("untrusted mode and write kinds rejected before building SQL", () => {
    for (const readerReady of [false, true]) for (const writerReady of [false, true]) {
        const helpers = loadWithFences(readerReady, writerReady);
        assert.throws(() => helpers.identityInsert("posts; DROP TABLE accounts", "normal"), /Invalid identity/);
        assert.throws(() => helpers.identityInsert("post", "' OR TRUE --"), /Invalid identity/);
    }
});

test("all recognized application writer routes call allowlisted helper or delegate to reviewed DB routine", () => {
    // routes/posts.js, routes/reactions.js, routes/follows.js, routes/reels.js all use
    // postIdentity.identityInsert for direct INSERT mode persistence.
    for (const rel of ["routes/posts.js", "routes/reels.js",
        "routes/reactions.js", "routes/follows.js"]) {
        assert.match(fs.readFileSync(path.join(base, rel), "utf8"), /postIdentity\.identityInsert\(/,
            rel + " must not accidentally omit explicit mode persistence");
    }
    // routes/comments.js delegates to reviewed DB routines (basubasa_comment_create_v1/v2).
    // Mode persistence is inside the SQL routine; the route does NOT call identityInsert directly.
    // This is documented in BATCH1_COMMENT_V2_CONTRACT.md and BATCH1_WRITER_SQL_RECONCILIATION.md.
    const commentsSrc = fs.readFileSync(path.join(base, "routes/comments.js"), "utf8");
    assert.match(commentsSrc, /basubasa_comment_create_v1|basubasa_comment_create_v2|createCommentV2|createComment/,
        "routes/comments.js must delegate creation to a reviewed comment creation handler");
    assert.doesNotMatch(commentsSrc, /INSERT INTO comments/,
        "routes/comments.js must not contain direct table INSERT (mode persistence is inside DB routine)");
});

test("normal and mixed-mode post creation retain existing publication blocks", () => {
    const posts = fs.readFileSync(path.join(base, "routes/posts.js"), "utf8");
    assert.match(posts, /options\.mode === "normal" && !require\("\.\.\/services\/postIdentity"\)\.IDENTITY_SCHEMA_READY/);
    assert.match(posts, /req\.user\.accountType === "normal" && options\.mode === "anonymous"/);
});
