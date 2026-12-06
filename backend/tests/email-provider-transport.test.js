"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { deliver } = require("../services/emailTransport");
const { compose } = require("../services/email");
const { encrypt, decrypt, tokenHash, queueEnabled } = require("../services/emailOutbox");
const fakeMessage = { to: "user@example.invalid", subject: "test", text: "body" };
const saved = { ...process.env };
const fakeSdk = { SendEmailCommand: class SendEmailCommand { constructor(input) { this.input = input; } } };

test("default provider stays Resend, outbox disabled by default", () => {
    assert.equal(require("../services/emailTransport").primaryProvider(), "resend");
    assert.equal(queueEnabled(), false);
});

test("SESv2 command shape and provider receipt without a network call", async () => {
    let call = null;
    const client = { async send(command) { call = command.input; return { MessageId: "ses-123" }; } };
    const receipt = await deliver(fakeMessage, {
        provider: "ses", testMode: true, ses: { sdk: fakeSdk, client }
    });
    assert.deepEqual(receipt, { provider: "ses", id: "ses-123" });
    assert.equal(call.Destination.ToAddresses[0], "user@example.invalid");
    assert.equal(call.Content.Simple.Subject.Data, "test");
    assert.equal(call.Content.Simple.Body.Text.Data, "body");
    assert.ok(call.FromEmailAddress.includes("@basubasa.com"));
});

test("SES uncertain timeout MUST NOT trigger Resend fallback", async () => {
    process.env.BASUBASA_EMAIL_FALLBACK_RESEND = "1";
    let called = 0;
    try {
        await assert.rejects(deliver(fakeMessage, { provider: "ses", testMode: true,
            ses: { sdk: fakeSdk, client: { async send() { throw new Error("socket timeout"); } } },
            resend: { client: { emails: { async send() { called++; return { data: { id: "oops" } }; } } } }
        }), /socket timeout/);
        assert.equal(called, 0);
    } finally { delete process.env.BASUBASA_EMAIL_FALLBACK_RESEND; }
});

test("explicit SES throttle may fall back to Resend once", async () => {
    process.env.BASUBASA_EMAIL_FALLBACK_RESEND = "1";
    let called = 0;
    try {
        const receipt = await deliver(fakeMessage, { provider: "ses", testMode: true,
            ses: { sdk: fakeSdk, client: { async send() {
                const e = new Error("throttled"); e.name = "ThrottlingException"; throw e;
            } } },
            resend: { client: { emails: { async send() { called++; return { data: { id: "r-1" } }; } } } }
        });
        assert.deepEqual(receipt, { provider: "resend", id: "r-1" });
        assert.equal(called, 1);
    } finally { delete process.env.BASUBASA_EMAIL_FALLBACK_RESEND; }
});

test("encrypted outbox payload roundtrip, tamper detection, no plaintext", () => {
    const original = process.env.BASUBASA_EMAIL_OUTBOX_KEY;
    process.env.BASUBASA_EMAIL_OUTBOX_KEY = crypto.randomBytes(32).toString("base64");
    try {
        const token = crypto.randomBytes(32).toString("hex");
        const row = encrypt({ token });
        assert.equal(row.encrypted.includes(Buffer.from(token)), false);
        assert.deepEqual(decrypt({ payload_encrypted: row.encrypted, nonce: row.nonce, tag: row.tag }), { token });
        assert.match(tokenHash(token), /^[a-f0-9]{64}$/);
        row.tag[0] ^= 1;
        assert.throws(() => decrypt({ payload_encrypted: row.encrypted, nonce: row.nonce, tag: row.tag }));
    } finally {
        if (original === undefined) delete process.env.BASUBASA_EMAIL_OUTBOX_KEY;
        else process.env.BASUBASA_EMAIL_OUTBOX_KEY = original;
    }
});

test("templates preserve verification, reset, and email change URLs", () => {
    for (const [kind, part] of [["verification", "verify-email"], ["password-reset", "reset-password"], ["email-change-proof", "change-email"]]) {
        const mail = compose(kind, fakeMessage.to, { token: "a".repeat(64) });
        assert.ok(mail.text.includes("https://basubasa.com/" + part));
        assert.ok(mail.text.includes("a".repeat(64)));
    }
    const notice = compose("email-change-notice", fakeMessage.to, { newEmail: "new@example.invalid" });
    assert.ok(notice.text.includes("new@example.invalid"));
});

test("NODE_ENV=test blocks live delivery without explicit test injection", async () => {
    assert.deepEqual(await deliver(fakeMessage), { provider: "test", skipped: true });
});

test("signup Turnstile challenge verified server-side, rejects failed checks", async () => {
    const { verifySignupChallenge } = require("../services/signupChallenge");
    const old = process.env.BASUBASA_TURNSTILE_SECRET_KEY;
    process.env.BASUBASA_TURNSTILE_SECRET_KEY = "fake-secret-used-in-test-only";
    const req = { body: { turnstileToken: "fake-token-test" }, ip: "192.0.2.17" };
    try {
        const yes = await verifySignupChallenge(req, { testMode: true, fetch: async (url, options) => {
            assert.match(url, /^https:\/\/challenges.cloudflare.com\/turnstile\//);
            const form = new URLSearchParams(options.body);
            assert.equal(form.get("remoteip"), "192.0.2.17");
            return { ok: true, async json() { return { success: true }; } };
        } });
        assert.equal(yes, true);
        assert.equal(await verifySignupChallenge(req, { testMode: true,
            fetch: async () => ({ ok: true, async json() { return { success: false }; } }) }), false);
        assert.equal(await verifySignupChallenge({ body: {}, ip: req.ip }, { testMode: true }), false);
    } finally {
        if (old === undefined) delete process.env.BASUBASA_TURNSTILE_SECRET_KEY;
        else process.env.BASUBASA_TURNSTILE_SECRET_KEY = old;
    }
});
