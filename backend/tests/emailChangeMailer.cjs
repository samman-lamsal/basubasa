"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
assert.equal(process.env.NODE_ENV, "test");
assert.equal(process.env.DB_NAME, "socialapp_test");
const outbox = process.env.BASUBASA_EMAIL_CHANGE_TEST_OUTBOX;
assert.ok(outbox && outbox.startsWith("/tmp/basubasa-email-change-"));
const target = require.resolve("../services/email.js");
function record(type, to, token = null) {
    assert.match(to, /@basubasa\.invalid$/);
    fs.appendFileSync(outbox, JSON.stringify({ type, to, token }) + "\n", { mode: 0o600 });
    return Promise.resolve({ intercepted: true });
}
require.cache[target] = {
    id: target, filename: target, loaded: true,
    exports: {
        sendVerificationEmail: (to, token) => record("verify", to, token),
        sendPasswordResetEmail: (to, token) => record("password-reset", to, token),
        sendEmailChangeVerification: (to, token) => record("change-confirm", to, token),
        sendEmailChangeNotice: (to, newEmail) => record("change-notice", to, newEmail)
    }
};
console.log("[AUTOMATED TEST] Real email delivery disabled");
