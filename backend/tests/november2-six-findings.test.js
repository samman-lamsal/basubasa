"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");
const read = relative => fs.readFileSync(path.join(root, relative), "utf8");
const storySql = read("migrations/20261102_story_highlight_sql_least_privilege_completion_REVIEW_ONLY.sql");
const commentSql = read("migrations/20261102_comment_v2_http_sql_completion_REVIEW_ONLY.sql");
const readerSql = read("migrations/20261102_comment_reader_capability_completion_REVIEW_ONLY.sql");
const storyAccess = read("services/storyAccess.js");
const highlights = read("routes/highlights.js");

test("Story attachment policy requires moderator approval and latest approve", () => {
    assert.doesNotMatch(storyAccess, /BASUBASA_STORY_AUTO_CLEAR_IMAGES/);
    assert.doesNotMatch(storyAccess, /m\.public_delivery_status\s*=\s*['"]pending['"]/);
    assert.match(storyAccess, /m\.public_delivery_status\s*=\s*['"]approved['"]/);
    assert.match(storyAccess, /ORDER BY r\.created_at DESC,r\.id DESC LIMIT 1\)='approve'/);
    assert.doesNotMatch(storySql, /m\.public_delivery_status='pending'/);
    assert.match(storySql, /m\.public_delivery_status='approved'/);
    assert.match(storySql, /ORDER BY r\.created_at DESC,r\.id DESC LIMIT 1\)='approve'/);
});

test("Comment visibility is fail-closed for classification, aliases, and owner state", () => {
    for (const fragment of [
        "post_mode text",
        "ELSE\n    RETURN 'hidden';",
        "owner_status IS DISTINCT FROM 'active'",
        "owner_deletion_requested_at IS NOT NULL",
        "length(aa.public_alias)=13",
        "aa.public_alias ~ '^anon_[0-9a-f]{8}$'",
        "a.status='active'",
        "a.account_type='anonymous'"
    ]) assert.ok(commentSql.includes(fragment) || readerSql.includes(fragment), fragment);
});

test("Story authorization binds the signed auth_version and rejects missing fields", () => {
    assert.match(storySql, /jsonb_typeof\(b->4\)<>'number'/);
    assert.match(storySql, /auth_version:=\(b->>4\)::integer/);
    assert.match(storySql, /a\.auth_version IS DISTINCT FROM auth_version/);
    assert.match(storySql, /jsonb_typeof\(b->5\)<>'string'/);
});

test("Comment reader aggregates flat objects and Highlight validates create/rename titles", () => {
    assert.match(readerSql, /jsonb_agg\(x\.x ORDER BY x\.created_at,x\.id\)/);
    assert.match(readerSql, /a\.status='active'/);
    assert.match(highlights, /const badTitle = title =>/);
    assert.match(highlights, /router\.post\("\/",requireUnrestricted,async\(req,res\)=>\{/);
    assert.match(highlights, /router\.patch\("\/:highlightId",requireUnrestricted,async\(req,res\)=>\{/);
    assert.equal((highlights.match(/if\(badTitle\(title\)\)return res\.status\(400\)/g) || []).length, 2);
});

test("Lock-only ACLs remove UPDATE(id) and require RLS", () => {
    assert.doesNotMatch(commentSql, /GRANT UPDATE\(id\) ON public\.accounts/);
    assert.doesNotMatch(storySql, /GRANT UPDATE\(id\) ON public\.(accounts|media_assets)/);
    assert.match(commentSql, /c\.relname='accounts' AND c\.relrowsecurity/);
    assert.match(storySql, /c\.relname='media_assets' AND c\.relrowsecurity/);
    assert.match(commentSql, /GRANT UPDATE\(updated_at\) ON public\.accounts/);
    assert.match(storySql, /GRANT UPDATE\(deleted_at\) ON public\.media_assets/);
});

function response() {
    return {
        code: 200,
        headers: {},
        body: undefined,
        status(code) { this.code = code; return this; },
        set(key, value) { this.headers[key] = value; return this; },
        vary(value) { this.headers.Vary = value; return this; },
        json(body) { this.body = body; return this; }
    };
}

function loadCommentGet(readResult) {
    const handlers = new Map();
    const router = {
        use() {},
        post(pathname, ...chain) { handlers.set(`post ${pathname}`, chain); },
        patch(pathname, ...chain) { handlers.set(`patch ${pathname}`, chain); },
        delete(pathname, ...chain) { handlers.set(`delete ${pathname}`, chain); },
        get(pathname, ...chain) { handlers.set(`get ${pathname}`, chain); }
    };
    const deps = {
        express: { Router: () => router },
        "../db": { async query() { throw new Error("unexpected route database call"); } },
        "../services/safeErrorLog": { logError() {} },
        "../services/readCapability": { signedRead: async () => readResult },
        "../services/postIdentity": require("../services/postIdentity"),
        "../services/commentMutationProof": { signedMutation: () => ({ expiresAt: 1, signature: "stub" }) },
        "../middleware/requireSessionBoundMutation": (req, res, next) => next(),
        "../middleware/auth": (req, res, next) => next(),
        "../middleware/requireUnrestricted": (req, res, next) => next(),
        "../middleware/optionalAuth": (req, res, next) => next(),
        "../middleware/privatePostVisibility": {
            fromBody: (req, res, next) => next(),
            fromReadableBody: (req, res, next) => next(),
            fromParam: (req, res, next) => next(),
            fromReadableParam: (req, res, next) => next()
        },
        "../services/accountWriterTransaction": async () => { throw new Error("unexpected mutation call"); },
        "../services/createComment": async () => {},
        "../services/createCommentV2": async () => {},
        "../services/identitySchemaReadiness": { IDENTITY_SCHEMA_READY: false, IDENTITY_WRITERS_READY: false },
        "../services/accessTokenPolicy": { isUuid: value => typeof value === "string" && value.length === 36 }
    };
    const mod = { exports: {} };
    vm.runInNewContext(read("routes/comments.js"), {
        module: mod,
        exports: mod.exports,
        Buffer,
        console: { error() {} },
        require(name) {
            assert.ok(Object.hasOwn(deps, name), `Unexpected dependency: ${name}`);
            return deps[name];
        }
    }, { filename: "routes/comments.js" });
    return handlers.get("get /:postId");
}

async function invoke(chain, readResult, user) {
    const req = { params: { postId: "11111111-1111-4111-8111-111111111111" }, query: {}, user };
    const res = response();
    let index = 0;
    const next = async () => {
        const handler = chain[index++];
        if (handler) return handler(req, res, next);
    };
    await next();
    return res;
}

test("Comment HTTP response exposes flat comment objects and denies hidden pages", async () => {
    const row = {
        id: "22222222-2222-4222-8222-222222222222",
        post_id: "11111111-1111-4111-8111-111111111111",
        parent_comment_id: null,
        content: "visible",
        created_at: "2026-11-02T00:00:00.000Z",
        cursor_created_at: "2026-11-02T00:00:00.000000Z",
        identity_mode: "normal",
        anonymous_alias_id: null,
        anonymous_context_exists: false,
        account_type: "normal",
        username: "normal",
        display_name: "Normal",
        public_alias: null
    };
    const allow = { outcome: "ok", decision: "allow", rows: [row] };
    const allowed = await invoke(loadCommentGet(allow), allow, { id: "33333333-3333-4333-8333-333333333333" });
    assert.equal(allowed.code, 200);
    assert.deepEqual(JSON.parse(JSON.stringify(allowed.body.comments)), [{
        id: row.id,
        postId: row.post_id,
        parentCommentId: null,
        content: "visible",
        createdAt: row.created_at,
        author: { type: "normal", username: "normal", displayName: "Normal" }
    }]);
    assert.equal(Object.hasOwn(allowed.body.comments[0], "x"), false);

    const hidden = { outcome: "ok", decision: "hidden", rows: [] };
    const denied = await invoke(loadCommentGet(hidden), hidden, null);
    assert.equal(denied.code, 404);
    assert.equal(denied.body.success, false);
});
