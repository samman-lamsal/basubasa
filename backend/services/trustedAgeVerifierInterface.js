"use strict";

const crypto = require("node:crypto");
const { calendarDate, years } = require("./agePolicy");
const { logError: logFailureSafely } = require("./safeErrorLog");

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_SKEW_SECONDS = 300; // 5 minute max webhook clock skew
const APPROVED_PROVIDERS = new Set(["trusted_manual_review_v1", "persona", "veriff", "yoti"]);

class VerifierError extends Error {
    constructor(status, code, message) {
        super(message);
        this.name = "VerifierError";
        this.status = status;
        this.code = code;
    }
}

/**
 * Validates the cryptographic signature of an age verifier webhook payload.
 * Supports HMAC-SHA256 with timestamp replay protection.
 */
function validateVerifierWebhookSignature({ rawBody, signatureHeader, secret, timestampHeader, now = Date.now() }) {
    if (!process.env.BASUBASA_AGE_VERIFIER_ENABLED || process.env.BASUBASA_AGE_VERIFIER_ENABLED !== "1") {
        throw new VerifierError(503, "VERIFIER_DISABLED", "Third-party age verification provider is not enabled");
    }
    if (!secret || typeof secret !== "string" || secret.length < 32) {
        throw new VerifierError(500, "VERIFIER_SECRET_CONFIG_MISSING", "Provider shared secret is not properly configured");
    }
    if (!rawBody || typeof rawBody !== "string") {
        throw new VerifierError(400, "VERIFIER_PAYLOAD_REQUIRED", "Raw webhook body is required for signature verification");
    }
    if (!signatureHeader || typeof signatureHeader !== "string") {
        throw new VerifierError(401, "VERIFIER_SIGNATURE_MISSING", "Webhook signature header is missing");
    }

    // Verify timestamp freshness if provided
    if (timestampHeader) {
        const timestampMs = Number(timestampHeader) * 1000;
        if (!Number.isFinite(timestampMs) || Math.abs(now - timestampMs) > MAX_SKEW_SECONDS * 1000) {
            throw new VerifierError(401, "VERIFIER_TIMESTAMP_SKEW", "Webhook timestamp is outside acceptable clock window");
        }
    }

    const payloadToSign = timestampHeader ? `${timestampHeader}.${rawBody}` : rawBody;
    const computed = crypto.createHmac("sha256", secret).update(payloadToSign).digest("hex");

    const sigBuf = Buffer.from(signatureHeader.replace(/^v1=/, ""), "hex");
    const compBuf = Buffer.from(computed, "hex");

    if (sigBuf.length !== compBuf.length || !crypto.timingSafeEqual(sigBuf, compBuf)) {
        throw new VerifierError(401, "VERIFIER_SIGNATURE_INVALID", "Webhook signature verification failed");
    }

    return true;
}

/**
 * Parses and sanitizes the provider attestation payload.
 */
function parseVerifierAttestation(payload) {
    if (!payload || typeof payload !== "object") {
        throw new VerifierError(400, "INVALID_ATTESTATION_PAYLOAD", "Attestation payload must be an object");
    }

    // Validate provider identity (safe unknown-provider behavior)
    const provider = String(payload.provider || payload.verifier || "trusted_manual_review_v1").toLowerCase();
    if (!APPROVED_PROVIDERS.has(provider)) {
        throw new VerifierError(400, "UNSUPPORTED_AGE_PROVIDER", `Unknown or unauthorized age verification provider: ${provider}`);
    }

    const accountId = payload.accountId || payload.account_id || payload.client_reference_id;
    if (!accountId || typeof accountId !== "string" || !UUID_RE.test(accountId)) {
        throw new VerifierError(400, "INVALID_ACCOUNT_ID", "Attestation must specify a valid account UUID");
    }

    const verificationStatus = String(payload.status || "").toLowerCase();
    if (!["passed", "completed", "failed", "rejected"].includes(verificationStatus)) {
        throw new VerifierError(400, "INVALID_VERIFICATION_STATUS", "Unsupported verification status in attestation");
    }

    const verifiedDob = calendarDate(payload.verifiedDob || payload.verified_dob || payload.date_of_birth);
    if (verificationStatus === "passed" || verificationStatus === "completed") {
        if (!verifiedDob) {
            throw new VerifierError(400, "INVALID_VERIFIED_DOB", "Verified date of birth (YYYY-MM-DD) is required for successful verification");
        }
    }

    const eventId = typeof (payload.eventId || payload.event_id || payload.id) === "string"
        ? (payload.eventId || payload.event_id || payload.id).slice(0, 128)
        : null;

    return Object.freeze({
        provider,
        eventId,
        accountId,
        passed: verificationStatus === "passed" || verificationStatus === "completed",
        verifiedDob,
        referenceId: typeof payload.referenceId === "string" ? payload.referenceId.slice(0, 128) : null
    });
}

/**
 * Applies a verified age attestation atomically inside a database transaction.
 * Strictly adheres to accounts_age_verification_binding_sec05 constraints and
 * guarantees durable replay protection via basubasa_collector_nonces.
 */
async function applyVerifiedAttestation(pool, attestation) {
    const { provider, eventId, referenceId, accountId, passed, verifiedDob } = attestation;
    const client = await pool.connect();
    let begun = false;

    try {
        await client.query("BEGIN");
        begun = true;
        await client.query("SET LOCAL lock_timeout = '3s'");

        // 1. Durable Webhook Event Deduplication
        // Prevents replay attacks even within the timestamp skew window
        const dedupSeed = (eventId || referenceId || `${accountId}:${verifiedDob}:${passed}`);
        const nonceHash = crypto.createHash("sha256").update(`age_attestation:${provider}:${dedupSeed}`).digest("hex");

        try {
            await client.query(`
                INSERT INTO public.basubasa_collector_nonces (nonce, expires_at)
                VALUES ($1, clock_timestamp() + INTERVAL '1 hour')
            `, [nonceHash]);
        } catch (nonceErr) {
            if (nonceErr.code === "23505") { // Unique violation
                throw new VerifierError(409, "DUPLICATE_WEBHOOK_EVENT", "Webhook event has already been processed");
            }
            throw nonceErr;
        }

        // 2. Lock account row FOR UPDATE
        const accRes = await client.query(`
            SELECT id, status, date_of_birth::text, is_minor,
                   age_verified_at, age_verified_dob::text, age_verification_method,
                   (clock_timestamp() AT TIME ZONE 'UTC')::date::text AS today
            FROM public.accounts
            WHERE id = $1 AND status IN ('active', 'restricted')
            FOR UPDATE
        `, [accountId]);

        if (accRes.rowCount !== 1) {
            throw new VerifierError(404, "ACCOUNT_NOT_FOUND", "Account does not exist or is not active");
        }

        const account = accRes.rows[0];

        if (!passed) {
            // Failed verification: do not mutate age_verified columns, ensure monetization disabled
            await client.query(`
                INSERT INTO public.basubasa_account_monetization
                (account_id, status, monetization_enabled, account_age_eligible)
                VALUES ($1, 'ineligible', false, false)
                ON CONFLICT (account_id) DO UPDATE SET
                    monetization_enabled = false,
                    account_age_eligible = false,
                    updated_at = clock_timestamp()
            `, [accountId]);

            await client.query("COMMIT");
            return { success: true, verified: false, outcome: "VERIFICATION_REJECTED" };
        }

        // Must reconcile declared date_of_birth with verified_dob.
        // accounts_age_verification_binding_sec05 requires:
        // date_of_birth IS NOT NULL AND age_verified_dob = date_of_birth
        if (account.date_of_birth && account.date_of_birth !== verifiedDob) {
            throw new VerifierError(409, "DOB_MISMATCH", "Verified DOB does not match declared DOB; requires manual review");
        }

        const calculatedAge = years(verifiedDob, account.today);
        if (calculatedAge === null || calculatedAge < 13 || calculatedAge > 120) {
            throw new VerifierError(400, "ADMISSION_AGE_OUT_OF_RANGE", "Verified age is outside platform admission bounds");
        }

        const isMinor = calculatedAge < 18;

        // Write attestation satisfying accounts_age_verification_binding_sec05
        await client.query(`
            UPDATE public.accounts
            SET date_of_birth = $2::date,
                is_minor = $3,
                age_verified_at = clock_timestamp(),
                age_verified_dob = $2::date,
                age_verification_method = 'trusted_manual_review_v1'
            WHERE id = $1
        `, [accountId, verifiedDob, isMinor]);

        if (isMinor) {
            // Enforce minor safety: mark ads ineligible and monetization ineligible
            for (const [table, col] of [["posts", "post_id"], ["reels", "reel_id"]]) {
                await client.query(`
                    INSERT INTO public.basubasa_ad_eligibility
                    (${col}, eligible, ineligibility_reason, assessed_by)
                    SELECT id, false, 'minor_account', 'system_rule'
                    FROM public.${table} WHERE account_id = $1
                    ON CONFLICT (${col}) DO UPDATE SET
                        eligible = false,
                        ineligibility_reason = 'minor_account',
                        assessed_at = clock_timestamp()
                `, [accountId]);
            }

            await client.query(`
                INSERT INTO public.basubasa_account_monetization
                (account_id, status, monetization_enabled, account_age_eligible, parental_consent_required)
                VALUES ($1, 'ineligible', false, false, true)
                ON CONFLICT (account_id) DO UPDATE SET
                    monetization_enabled = false,
                    account_age_eligible = false,
                    parental_consent_required = true,
                    updated_at = clock_timestamp()
            `, [accountId]);
        } else {
            // Verified adult: unlock creator age eligibility gate in basubasa_account_monetization
            await client.query(`
                INSERT INTO public.basubasa_account_monetization
                (account_id, status, monetization_enabled, account_age_eligible, parental_consent_required)
                VALUES ($1, 'active', false, true, false)
                ON CONFLICT (account_id) DO UPDATE SET
                    account_age_eligible = true,
                    parental_consent_required = false,
                    updated_at = clock_timestamp()
            `, [accountId]);
        }

        await client.query("COMMIT");

        return {
            success: true,
            verified: true,
            isAdult: !isMinor,
            calculatedAge,
            outcome: isMinor ? "VERIFIED_MINOR" : "VERIFIED_ADULT"
        };
    } catch (err) {
        if (begun) {
            try { await client.query("ROLLBACK"); } catch (_) {}
        }
        logFailureSafely("api.service", "Apply verified attestation error:", err.code || err.message);
        throw err;
    } finally {
        client.release();
    }
}

module.exports = {
    validateVerifierWebhookSignature,
    parseVerifierAttestation,
    applyVerifiedAttestation,
    VerifierError,
    APPROVED_PROVIDERS
};
