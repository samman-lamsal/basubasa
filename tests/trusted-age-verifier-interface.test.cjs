"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const {
    validateVerifierWebhookSignature,
    parseVerifierAttestation,
    applyVerifiedAttestation,
    VerifierError
} = require("../backend/services/trustedAgeVerifierInterface");

const SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const TEST_ACCOUNT = "11111111-1111-4111-8111-111111111111";

test("verifier: disabled when BASUBASA_AGE_VERIFIER_ENABLED is not '1'", () => {
    delete process.env.BASUBASA_AGE_VERIFIER_ENABLED;
    assert.throws(() => {
        validateVerifierWebhookSignature({ rawBody: "{}", signatureHeader: "sig", secret: SECRET });
    }, (err) => err instanceof VerifierError && err.code === "VERIFIER_DISABLED");
});

test("verifier: validates correct HMAC signature and fresh timestamp", () => {
    process.env.BASUBASA_AGE_VERIFIER_ENABLED = "1";
    const body = JSON.stringify({ accountId: TEST_ACCOUNT, status: "passed", verifiedDob: "1995-05-15" });
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const payload = `${timestamp}.${body}`;
    const sig = "v1=" + crypto.createHmac("sha256", SECRET).update(payload).digest("hex");

    const valid = validateVerifierWebhookSignature({
        rawBody: body,
        signatureHeader: sig,
        secret: SECRET,
        timestampHeader: timestamp
    });
    assert.equal(valid, true);
});

test("verifier: rejects stale timestamp beyond 300 seconds", () => {
    process.env.BASUBASA_AGE_VERIFIER_ENABLED = "1";
    const body = "{}";
    const oldTimestamp = (Math.floor(Date.now() / 1000) - 301).toString();
    const payload = `${oldTimestamp}.${body}`;
    const sig = crypto.createHmac("sha256", SECRET).update(payload).digest("hex");

    assert.throws(() => {
        validateVerifierWebhookSignature({
            rawBody: body,
            signatureHeader: sig,
            secret: SECRET,
            timestampHeader: oldTimestamp
        });
    }, (err) => err instanceof VerifierError && err.code === "VERIFIER_TIMESTAMP_SKEW");
});

test("verifier: parseVerifierAttestation extracts verified adult fields", () => {
    const raw = {
        accountId: TEST_ACCOUNT,
        status: "passed",
        verifiedDob: "1998-10-20",
        referenceId: "ref_persona_123"
    };
    const parsed = parseVerifierAttestation(raw);
    assert.equal(parsed.accountId, TEST_ACCOUNT);
    assert.equal(parsed.passed, true);
    assert.equal(parsed.verifiedDob, "1998-10-20");
    assert.equal(parsed.referenceId, "ref_persona_123");
});

test("verifier: rejects unknown or unsupported provider (safe unknown-provider behavior)", () => {
    const raw = {
        accountId: TEST_ACCOUNT,
        provider: "untrusted_fake_provider",
        status: "passed",
        verifiedDob: "1998-10-20"
    };
    assert.throws(() => {
        parseVerifierAttestation(raw);
    }, (err) => err instanceof VerifierError && err.code === "UNSUPPORTED_AGE_PROVIDER");
});

test("verifier: applyVerifiedAttestation unlocks monetization for verified adult", async () => {
    const executedQueries = [];
    let committed = false;

    const mockClient = {
        query: async (sql, params) => {
            executedQueries.push({ sql, params });
            if (sql === "BEGIN") return;
            if (sql === "COMMIT") { committed = true; return; }
            if (sql.includes("basubasa_collector_nonces")) return { rowCount: 1 };
            if (sql.includes("SELECT id, status, date_of_birth")) {
                return {
                    rowCount: 1,
                    rows: [{
                        id: TEST_ACCOUNT,
                        status: "active",
                        date_of_birth: "1998-10-20",
                        today: "2026-10-28"
                    }]
                };
            }
            if (sql.includes("UPDATE public.accounts")) return { rowCount: 1 };
            if (sql.includes("INSERT INTO public.basubasa_account_monetization")) return { rowCount: 1 };
            return { rowCount: 0, rows: [] };
        },
        release: () => {}
    };

    const mockPool = { connect: async () => mockClient };

    const result = await applyVerifiedAttestation(mockPool, {
        provider: "trusted_manual_review_v1",
        eventId: "evt_12345",
        accountId: TEST_ACCOUNT,
        passed: true,
        verifiedDob: "1998-10-20"
    });

    assert.equal(result.success, true);
    assert.equal(result.verified, true);
    assert.equal(result.isAdult, true);
    assert.equal(result.calculatedAge >= 18, true);
    assert.equal(committed, true);

    const nonceInsert = executedQueries.find(q => q.sql.includes("basubasa_collector_nonces"));
    assert.ok(nonceInsert, "Collector nonce deduplication insert executed");

    const monetizationUpdate = executedQueries.find(q => q.sql.includes("basubasa_account_monetization"));
    assert.ok(monetizationUpdate, "Monetization update query executed");
    assert.equal(monetizationUpdate.params[0], TEST_ACCOUNT, "accountId passed to monetization");
    assert.ok(monetizationUpdate.sql.includes("account_age_eligible"), "account_age_eligible set in query");
});

test("verifier: applyVerifiedAttestation detects durable replay via nonce conflict", async () => {
    let rolledBack = false;

    const mockClient = {
        query: async (sql) => {
            if (sql === "BEGIN") return;
            if (sql === "ROLLBACK") { rolledBack = true; return; }
            if (sql.includes("basubasa_collector_nonces")) {
                const err = new Error("duplicate key value violates unique constraint");
                err.code = "23505";
                throw err;
            }
            return { rowCount: 0, rows: [] };
        },
        release: () => {}
    };

    const mockPool = { connect: async () => mockClient };

    await assert.rejects(async () => {
        await applyVerifiedAttestation(mockPool, {
            provider: "trusted_manual_review_v1",
            eventId: "evt_duplicate_replay",
            accountId: TEST_ACCOUNT,
            passed: true,
            verifiedDob: "1998-10-20"
        });
    }, (err) => err instanceof VerifierError && err.code === "DUPLICATE_WEBHOOK_EVENT");

    assert.equal(rolledBack, true, "Transaction rolled back on replayed webhook");
});

test("verifier: applyVerifiedAttestation rejects mismatched DOB", async () => {
    let rolledBack = false;

    const mockClient = {
        query: async (sql) => {
            if (sql === "BEGIN") return;
            if (sql === "ROLLBACK") { rolledBack = true; return; }
            if (sql.includes("basubasa_collector_nonces")) return { rowCount: 1 };
            if (sql.includes("SELECT id, status, date_of_birth")) {
                return {
                    rowCount: 1,
                    rows: [{
                        id: TEST_ACCOUNT,
                        status: "active",
                        date_of_birth: "1990-01-01", // Mismatched declared DOB
                        today: "2026-10-28"
                    }]
                };
            }
            return { rowCount: 0, rows: [] };
        },
        release: () => {}
    };

    const mockPool = { connect: async () => mockClient };

    await assert.rejects(async () => {
        await applyVerifiedAttestation(mockPool, {
            provider: "trusted_manual_review_v1",
            accountId: TEST_ACCOUNT,
            passed: true,
            verifiedDob: "2000-05-05" // Does not match declared 1990-01-01
        });
    }, (err) => err instanceof VerifierError && err.code === "DOB_MISMATCH");

    assert.equal(rolledBack, true, "Transaction rolled back on DOB mismatch");
});
