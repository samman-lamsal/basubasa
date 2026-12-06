"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { identityPolicy, IDENTITY_SCHEMA_READY } = require("../services/identitySchemaReadiness");
const { publicAuthor, readableNotificationIdentitySQL } = require("../services/postIdentity");

test("readiness is closed and default SQL never references uninstalled mode columns", () => {
    assert.equal(IDENTITY_SCHEMA_READY, false);
    const policy = identityPolicy();
    for (const sql of Object.values(policy).filter(v => typeof v === "string")) {
        assert.doesNotMatch(sql, /\b(?:posting_mode|author_mode|actor_mode)\b/);
    }
    assert.equal(policy.normalPost, "FALSE");
    assert.equal(policy.postMode, "NULL::text");
});

test("review-only ready policy requires explicit modes and owner/context matches", () => {
    // This constructs SQL strings only; it neither changes the runtime fence
    // nor probes a schema, opens a database, or validates PostgreSQL behavior.
    const policy = identityPolicy(true);
    assert.match(policy.post, /p.posting_mode = 'anonymous'/);
    assert.match(policy.post, /p.posting_mode = 'normal'/);
    assert.match(policy.post, /identity_alias.account_id = p.account_id/);
    assert.match(policy.post, /identity_alias.context_id = p.id/);
    assert.match(policy.comment, /identity_alias.context_id = c.post_id/);
    assert.match(policy.notification, /COALESCE\(n.post_id, n.reel_id\)/);
    assert.match(readableNotificationIdentitySQL, /n.post_id IS NOT NULL AND n.reel_id IS NULL/);
});

test("missing legacy alias and lost history never establish normal identity", () => {
    for (const anonymous_context_exists of [true, false, undefined]) {
        assert.equal(publicAuthor({ account_type: "normal", anonymous_alias_id: null,
            anonymous_context_exists, username: "must-not-leak" }), null);
    }
    assert.equal(publicAuthor({ identity_mode: "anonymous", account_type: "normal",
        anonymous_alias_id: null, username: "must-not-leak" }), null);
});

test("mode contradictions and malformed alias formats quarantine one record", () => {
    assert.equal(publicAuthor({ identity_mode: "normal", account_type: "normal",
        anonymous_alias_id: "alias", public_alias: "anon_1234abcd" }), null);
    assert.equal(publicAuthor({ identity_mode: "unexpected", account_type: "normal" }), null);
    for (const public_alias of [null, "legacy", "anon_1234abcd\n", "anon_1234abcD", 123]) {
        assert.equal(publicAuthor({ identity_mode: "anonymous", anonymous_alias_id: "alias", public_alias }), null);
    }
    assert.deepEqual(publicAuthor({ identity_mode: "normal", account_type: "normal",
        anonymous_alias_id: null, username: "reviewed-normal" }), { type: "normal", username: "reviewed-normal" });
});
