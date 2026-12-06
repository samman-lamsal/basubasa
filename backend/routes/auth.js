
const {logError:logFailureSafely}=require('../services/safeErrorLog');
const sessionHandlers = require("../services/sessionHandlers");
const sessionBound = require("../middleware/requireSessionBoundMutation");
const { approvedAvatarSQL } = require("../services/approvedAvatar");
const express = require("express");
const bcrypt = require("bcrypt");
const pool = require("../db");
const accountWriterTransaction = require("../services/accountWriterTransaction");
const recoveryTransaction = require("../services/rightsReviewTransaction");
const acquireCommentV2AccountScopedGate = require("../services/commentV2AccountScopedGate");
const jwt = require("jsonwebtoken");
const { ACCESS_TOKEN_ALGORITHM } = require("../services/accessTokenPolicy");
const crypto = require("crypto");
const {
    sendPasswordResetEmail,
    sendVerificationEmail
} = require("../services/email");

const { queueEnabled, queueEmailTx } = require("../services/emailOutbox");
require("../services/signupChallenge"); // T-1: loaded only for its startup guard against the retired flag

const ageEligibility = require("../services/ageEligibility");

const router = express.Router();

// T-1: human verification before any account or verification email is created (no-op unless BASUBASA_TURNSTILE_REQUIRED=1).
router.post("/register", require("../services/turnstile").requireTurnstile("register"), async (req, res) => {
    const { accountType, email, password, username, displayName, dateOfBirth, acceptedTerms, termsVersion } = req.body || {};

    if (!["normal", "anonymous"].includes(accountType)) {
        return res.status(400).json({
            success: false,
            error: "Invalid account type"
        });
    }

    if (
        typeof email !== "string" ||
        !email.trim() ||
        email.trim().length > 255 ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())
    ) {
        return res.status(400).json({
            success: false,
            error: "A valid email address is required"
        });
    }

    if (typeof password !== "string" || password.length < 8 ||
        Buffer.byteLength(password, "utf8") > 72) {
        return res.status(400).json({
            success: false,
            error: "Password must be 8-72 bytes"
        });
    }

    if (accountType === "normal" &&
        (typeof username !== "string" || !/^[a-z0-9_]{3,30}$/i.test(username.trim()))) {
        return res.status(400).json({
            success: false,
            error: "Username must be 3-30 characters using letters, numbers or underscores"
        });
    }
    if (displayName !== undefined &&
        (typeof displayName !== "string" || displayName.length > 100)) {
        return res.status(400).json({ success: false, error: "Invalid display name" });
    }
    // D33 (REVIEW ONLY): Basubasa V1 is 18+ WORLDWIDE. Enforced here on the server (never trusting a client
    // checkbox) and again by the accounts insert trigger with the database clock. Nothing is stored on refusal.
    const dobCheck = ageEligibility.classifyDob(dateOfBirth, ageEligibility.utcToday());
    if (dobCheck.status !== "eligible") {
        return res.status(400).json(dobCheck.status === "underage"
            ? { success: false, code: "AGE_INELIGIBLE", error: "You must be 18 or older to create a Basubasa account." }
            : { success: false, code: "AGE_DOB_INVALID", error: "Enter a valid date of birth." });
    }
    // C-1 (REVIEW ONLY): acceptance of the CURRENT Terms is a server-side condition of registration, recorded with the
    // account (version here, time stamped by the database). A direct API call without it creates nothing.
    const {TERMS_VERSION} = require("../services/legalVersions");
    if (acceptedTerms !== true) {
        return res.status(400).json({ success: false, code: "TERMS_NOT_ACCEPTED",
            error: "You need to agree to the Terms of Service and Community Guidelines to create an account." });
    }
    if (termsVersion !== TERMS_VERSION) {
        return res.status(400).json({ success: false, code: "TERMS_VERSION_STALE",
            error: "Our Terms have changed. Please reload the page and review them before creating your account." });
    }
    // T-1: the human check already ran in the requireTurnstile middleware on this route (single-use token). The older
    // verifySignupChallenge path is retired (services/signupChallenge.js refuses startup if its flag is set).

    try {
        const { account, verificationToken } = await recoveryTransaction(pool, async client => {
            // Reserve the new UUID before any insert can take account/profile locks.
            // Unique email/username constraints remain the arbiter for signup races.
            const newAccountId = crypto.randomUUID();
            await acquireCommentV2AccountScopedGate(client, [newAccountId]);

            const passwordHash = await bcrypt.hash(password, 12);

            const accountResult = await client.query(
                `INSERT INTO accounts (account_type, email, password_hash, id, date_of_birth, terms_version)
                 VALUES ($1, $2, $3, $4, $5::date, $6)
                 RETURNING id, account_type, email, status, created_at`,
                [
                    accountType,
                    email ? email.trim().toLowerCase() : null,
                    passwordHash,
                    newAccountId,
                    dateOfBirth,
                    TERMS_VERSION
                ]
            );

            if (accountResult.rowCount !== 1 || !accountResult.rows[0]) throw new Error("REGISTRATION_ACCOUNT_WRITE_MISSING");
            const account = accountResult.rows[0];

            const verificationToken =
                crypto.randomBytes(32).toString("hex");

            const verificationTokenHash = crypto
                .createHash("sha256")
                .update(verificationToken)
                .digest("hex");

            const tokenInserted = await client.query(
                `INSERT INTO email_verification_tokens (
                    account_id,
                    token_hash,
                    expires_at
                 )
                 VALUES (
                    $1,
                    $2,
                    NOW() + INTERVAL '24 hours'
                 )`,
                [
                    account.id,
                    verificationTokenHash
                ]
            );

            if (tokenInserted.rowCount !== 1) throw new Error("REGISTRATION_TOKEN_WRITE_MISSING");

            if (accountType === "normal") {
                const cleanUsername = username.trim().toLowerCase();

                if (!/^[a-z0-9_]{3,30}$/.test(cleanUsername)) {
                    throw new Error("INVALID_USERNAME");
                }

                const profileInserted = await client.query(
                    `INSERT INTO normal_profiles
                        (account_id, username, display_name)
                     VALUES ($1, $2, $3)`,
                    [
                        account.id,
                        cleanUsername,
                        displayName ? displayName.trim() : cleanUsername
                    ]
                );
                if (profileInserted.rowCount !== 1) throw new Error("REGISTRATION_PROFILE_WRITE_MISSING");
            }

            if (queueEnabled()) {
                await queueEmailTx(client, "verification", account.id, account.email,
                    { token: verificationToken });
            }
            return { account, verificationToken };
        }, "rollback");

        try {
            if (!queueEnabled()) await sendVerificationEmail(
                account.email,
                verificationToken
            );
        } catch (emailError) {
            logFailureSafely('api.route',
                "Verification email delivery failed:",
                emailError.message
            );
        }

        return res.status(201).json({
            success: true,
            account: {
                id: account.id,
                accountType: account.account_type,
                email: account.email,
                status: account.status,
                emailVerified: false
            },
            verificationRequired: true
        });

    } catch (error) {

        if (error.message === "INVALID_USERNAME") {
            return res.status(400).json({
                success: false,
                error: "Username must be 3-30 characters using letters, numbers or underscores"
            });
        }

        if (error.code === "23505") {
            return res.status(409).json({
                success: false,
                error: "Email or username is already in use"
            });
        }

        logFailureSafely('api.route',error);

        return res.status(500).json({
            success: false,
            error: "Registration failed"
        });

    }
});
router.post("/login", sessionHandlers.login);
const requireAuth = require("../middleware/auth");

router.get("/me", requireAuth, async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT id, account_type, email, status, created_at, date_of_birth::text AS dob
             FROM accounts
             WHERE id = $1`,
            [req.user.id]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                error: "Account not found"
            });
        }

        const account = result.rows[0];

        // D30 (REVIEW ONLY): the caller's OWN public profile fields so clients need no extra lookup. Only the
        // authenticated account's row (req.user.id); never another account; no secrets or restricted columns.
        let profile = null;
        if (account.account_type === "normal") {
            const p = await pool.query(
                `SELECT np.username, np.display_name, np.bio, ${approvedAvatarSQL('np')} AS avatar_url, np.avatar_media_id, np.is_private
                 FROM normal_profiles np WHERE np.account_id = $1`,
                [req.user.id]
            );
            if (p.rowCount === 1) {
                const r = p.rows[0];
                profile = { username: r.username, displayName: r.display_name, bio: r.bio,
                    avatarUrl: r.avatar_url, avatarMediaId: r.avatar_media_id, isPrivate: r.is_private === true };
            }
        }

        res.set("Cache-Control", "private, no-store");
        return res.json({
            success: true,
            account: {
                id: account.id,
                accountType: account.account_type,
                email: account.email,
                status: account.status,
                createdAt: account.created_at,
                // D33: derived eligibility only (unknown | eligible | ineligible). The DOB itself is never returned here.
                ageStatus: ageEligibility.accountAgeStatus(account.dob, ageEligibility.utcToday()),
                profile
            }
        });

    } catch (error) {
        logFailureSafely('api.route',"Get account error:", error);

        return res.status(500).json({
            success: false,
            error: "Failed to load account"
        });
    }
});



// Verify an email address
// POST /api/auth/verify-email
router.post("/verify-email", async (req, res) => {
    const { token } = req.body || {};

    if (
        typeof token !== "string" ||
        !/^[a-f0-9]{64}$/i.test(token)
    ) {
        return res.status(400).json({
            success: false,
            error: "Invalid or expired verification token"
        });
    }

    const tokenHash = crypto
        .createHash("sha256")
        .update(token)
        .digest("hex");

    try {
        const outcome = await recoveryTransaction(pool, async client => {

            // Discover only the account ID without row locks. An expired,
            // already-used, or replaced token remains unauthorized unless the
            // original row-locked query below revalidates it.
            const candidate = await client.query(
                `SELECT account_id FROM email_verification_tokens WHERE token_hash = $1`,
                [tokenHash]
            );
            if (candidate.rowCount === 0) {
                return { rollback: true, status: 400, body: {
                    success: false,
                    error: "Invalid or expired verification token"
                } };
            }

            // Acquire the same deterministic transaction-scoped account lock
            // as the account lifecycle writers, BEFORE token/account row locks.
            // This gate remains inert while readiness fences stay false.
            await acquireCommentV2AccountScopedGate(client, [candidate.rows[0].account_id]);
            // Always account-before-token, independent of the dormant identity gate.
            // The joined token query still revalidates ownership, expiry and state.
            await client.query('SELECT id FROM accounts WHERE id = $1 FOR UPDATE',
                [candidate.rows[0].account_id]);

            const result = await client.query(
                `SELECT
                    evt.id AS verification_id,
                    evt.account_id
                 FROM email_verification_tokens evt
                 JOIN accounts a
                   ON a.id = evt.account_id
                 WHERE evt.token_hash = $1
                   AND evt.used_at IS NULL
                   AND evt.expires_at > clock_timestamp()
                   AND a.status = 'active'
                   AND a.deletion_requested_at IS NULL
                   AND a.deactivated_at IS NULL
                   AND evt.account_id = $2
                 FOR UPDATE OF evt, a`,
                [tokenHash, candidate.rows[0].account_id]
            );

            if (result.rowCount === 0) {

                return { rollback: true, status: 400, body: {
                    success: false,
                    error: "Invalid or expired verification token"
                } };
            }

            const verification = result.rows[0];

            // Consume the locked credential at wall-clock time, after password work.
            const consumed = await client.query(
                `UPDATE email_verification_tokens SET used_at = clock_timestamp()
                 WHERE id = $1 AND account_id = $2 AND token_hash = $3
                   AND used_at IS NULL AND expires_at > clock_timestamp()
                 RETURNING id`, [verification.verification_id, verification.account_id, tokenHash]);
            if (consumed.rowCount !== 1) return { rollback: true, status: 400,
                body: { success: false, error: "Invalid or expired verification token" } };

            const updated = await client.query(
                `UPDATE accounts
                 SET email_verified_at = COALESCE(
                        email_verified_at,
                        NOW()
                     ),
                     updated_at = NOW()
                 WHERE id = $1`,
                [verification.account_id]
            );

            if (updated.rowCount !== 1) throw new Error("RECOVERY_ACCOUNT_WRITE_MISSING");

            // Consume every outstanding verification token
            // for this account.
            await client.query(
                `UPDATE email_verification_tokens
                 SET used_at = NOW()
                 WHERE account_id = $1
                   AND used_at IS NULL`,
                [verification.account_id]
            );

            // Check again after all effects; an expired operation rolls back together.
            const current = await client.query(
                `SELECT id FROM email_verification_tokens
                 WHERE id = $1 AND account_id = $2 AND token_hash = $3
                   AND expires_at > clock_timestamp()`,
                [verification.verification_id, verification.account_id, tokenHash]);
            if (current.rowCount !== 1) return { rollback: true, status: 400,
                body: { success: false, error: "Invalid or expired verification token" } };
            return { status: 200, body: {
                success: true,
                message: "Email verified successfully"
            } };
        }, "rollback");
        return res.status(outcome.status).json(outcome.body);

    } catch (error) {

        logFailureSafely('api.route',"Verify email error:", error);

        return res.status(500).json({
            success: false,
            error: "Could not verify email"
        });

    }
});


// Request a new email-verification message
// POST /api/auth/resend-verification
router.post("/resend-verification", async (req, res) => {
    const { email } = req.body || {};

    const genericResponse = {
        success: true,
        message: "If the account requires verification, a new verification email will be sent."
    };

    if (
        typeof email !== "string" ||
        !email.trim()
    ) {
        return res.json(genericResponse);
    }

    const cleanEmail = email.trim().toLowerCase();

    try {
        const result = await pool.query(
            `SELECT id, email, email_verified_at
             FROM accounts
             WHERE email = $1
               AND status = 'active'
             LIMIT 1`,
            [cleanEmail]
        );

        // Do not reveal whether the account exists.
        if (result.rowCount === 0) {
            return res.json(genericResponse);
        }

        const account = result.rows[0];

        // Already verified: still return the same generic response.
        if (account.email_verified_at) {
            return res.json(genericResponse);
        }

        const verificationToken =
            crypto.randomBytes(32).toString("hex");

        const verificationTokenHash = crypto
            .createHash("sha256")
            .update(verificationToken)
            .digest("hex");

        const outcome = await recoveryTransaction(pool, async client => {
            await acquireCommentV2AccountScopedGate(client, [account.id]);

            // Lock account to serialize requests across all API workers.
            const locked = await client.query(
                `SELECT id FROM accounts WHERE id=$1 AND email_verified_at IS NULL
                   AND status='active' AND email=$2 AND deletion_requested_at IS NULL
                   AND deactivated_at IS NULL FOR UPDATE`, [account.id, cleanEmail]);
            if (!locked.rowCount) {
                return { rollback: true };
            }
            const throttle = await client.query(
                `SELECT COUNT(*) FILTER (WHERE expires_at > clock_timestamp() + INTERVAL '23 hours 58 minutes')::int AS recent,
                        COUNT(*) FILTER (WHERE expires_at > clock_timestamp())::int AS daily
                   FROM email_verification_tokens WHERE account_id=$1`, [account.id]);
            if (!Number.isSafeInteger(throttle.rows[0]?.recent) || throttle.rows[0].recent < 0 ||
                !Number.isSafeInteger(throttle.rows[0]?.daily) || throttle.rows[0].daily < 0) {
                throw new Error("RECOVERY_THROTTLE_UNAVAILABLE");
            }
            if (throttle.rows[0].recent > 0 || throttle.rows[0].daily >= 6) {
                return { rollback: true };
            }
            // Invalidate older outstanding verification links.
            await client.query(
                `UPDATE email_verification_tokens
                 SET used_at = NOW()
                 WHERE account_id = $1
                   AND used_at IS NULL`,
                [account.id]
            );

            const inserted = await client.query(
                `INSERT INTO email_verification_tokens (
                    account_id,
                    token_hash,
                    expires_at
                 )
                 VALUES (
                    $1,
                    $2,
                    NOW() + INTERVAL '24 hours'
                 )`,
                [
                    account.id,
                    verificationTokenHash
                ]
            );

            if (inserted.rowCount !== 1) throw new Error("RECOVERY_TOKEN_WRITE_MISSING");

            if (queueEnabled()) {
                await queueEmailTx(client, "verification", account.id, account.email,
                    { token: verificationToken });
            }
            return { rollback: false };
        }, "rollback");
        if (outcome.rollback) return res.json(genericResponse);

        try {
            if (!queueEnabled()) await sendVerificationEmail(
                account.email,
                verificationToken
            );
        } catch (emailError) {
            logFailureSafely('api.route',
                "Verification resend delivery failed:",
                emailError.message
            );
        }

        return res.json(genericResponse);

    } catch (error) {
        logFailureSafely('api.route',"Resend verification error:", error);

        // Keep response generic.
        return res.json(genericResponse);
    }
});


// Request a password reset
// POST /api/auth/forgot-password
router.post("/forgot-password", async (req, res) => {
    const { email } = req.body || {};

    const genericResponse = {
        success: true,
        message: "If an account with that email exists, password reset instructions will be sent."
    };

    if (
        typeof email !== "string" ||
        !email.trim()
    ) {
        return res.json(genericResponse);
    }

    try {
        const cleanEmail = email.trim().toLowerCase();

        const result = await pool.query(
            `SELECT id
             FROM accounts
             WHERE email = $1
               AND status = 'active'
             LIMIT 1`,
            [cleanEmail]
        );

        // Deliberately do not reveal whether the account exists.
        if (result.rowCount === 0) {
            return res.json(genericResponse);
        }

        const accountId = result.rows[0].id;

        const resetToken = crypto.randomBytes(32).toString("hex");

        const resetTokenHash = crypto
            .createHash("sha256")
            .update(resetToken)
            .digest("hex");

        const outcome = await recoveryTransaction(pool, async client => {
            await acquireCommentV2AccountScopedGate(client, [accountId]);

            // Lock account to serialize requests across multiple API processes.
            const locked = await client.query(
                `SELECT id FROM accounts WHERE id=$1 AND status='active' AND email=$2
                   AND deletion_requested_at IS NULL AND deactivated_at IS NULL FOR UPDATE`,
                [accountId, cleanEmail]);
            if (!locked.rowCount) {
                return { rollback: true };
            }
            const throttle = await client.query(
                `SELECT COUNT(*) FILTER (WHERE expires_at > clock_timestamp() + INTERVAL '28 minutes')::int AS recent,
                        COUNT(*) FILTER (WHERE expires_at > clock_timestamp() - INTERVAL '23 hours 30 minutes')::int AS daily
                 FROM password_reset_tokens WHERE account_id=$1`, [accountId]);
            if (!Number.isSafeInteger(throttle.rows[0]?.recent) || throttle.rows[0].recent < 0 ||
                !Number.isSafeInteger(throttle.rows[0]?.daily) || throttle.rows[0].daily < 0) {
                throw new Error("RECOVERY_THROTTLE_UNAVAILABLE");
            }
            if (throttle.rows[0].recent > 0 || throttle.rows[0].daily >= 5) {
                return { rollback: true };
            }
            // Only the newest reset request should remain valid.
            await client.query(
                `UPDATE password_reset_tokens
                 SET used_at = NOW()
                 WHERE account_id = $1
                   AND used_at IS NULL`,
                [accountId]
            );

            const inserted = await client.query(
                `INSERT INTO password_reset_tokens (
                    account_id,
                    token_hash,
                    expires_at
                 )
                 VALUES (
                    $1,
                    $2,
                    NOW() + INTERVAL '30 minutes'
                 )`,
                [
                    accountId,
                    resetTokenHash
                ]
            );

            if (inserted.rowCount !== 1) throw new Error("RECOVERY_TOKEN_WRITE_MISSING");

            if (queueEnabled()) {
                await queueEmailTx(client, "password-reset", accountId, cleanEmail,
                    { token: resetToken });
            }
            return { rollback: false };
        }, "rollback");
        if (outcome.rollback) return res.json(genericResponse);

        // In outbox mode, the raw reset token is encrypted before DB commit.
        try {
            if (!queueEnabled()) await sendPasswordResetEmail(
                cleanEmail,
                resetToken
            );
        } catch (emailError) {
            logFailureSafely('api.route',
                "Password reset email delivery failed:",
                emailError.message
            );
        }

        return res.json(genericResponse);

    } catch (error) {
        logFailureSafely('api.route',"Forgot password error:", error);

        // Still avoid leaking account existence/details.
        return res.json(genericResponse);
    }
});



// Complete a password reset
// POST /api/auth/reset-password
router.post("/reset-password", async (req, res) => {
    const { token, newPassword } = req.body || {};

    if (
        typeof token !== "string" ||
        !/^[a-f0-9]{64}$/i.test(token)
    ) {
        return res.status(400).json({
            success: false,
            error: "Invalid or expired reset token"
        });
    }

    if (
        typeof newPassword !== "string" ||
        newPassword.length < 8 ||
        Buffer.byteLength(newPassword, "utf8") > 72
    ) {
        return res.status(400).json({
            success: false,
            error: "New password must be 8-72 bytes"
        });
    }

    const tokenHash = crypto
        .createHash("sha256")
        .update(token)
        .digest("hex");

    try {
        const outcome = await recoveryTransaction(pool, async client => {

            // Discover only the account ID without row locks. An expired,
            // already-used, or replaced token remains unauthorized unless the
            // original row-locked query below revalidates it.
            const candidate = await client.query(
                `SELECT account_id FROM password_reset_tokens WHERE token_hash = $1`,
                [tokenHash]
            );
            if (candidate.rowCount === 0) {
                return { rollback: true, status: 400, body: {
                    success: false,
                    error: "Invalid or expired reset token"
                } };
            }

            // Acquire the same deterministic transaction-scoped account lock
            // as the account lifecycle writers, BEFORE token/account row locks.
            // This gate remains inert while readiness fences stay false.
            await acquireCommentV2AccountScopedGate(client, [candidate.rows[0].account_id]);
            // Always account-before-token, independent of the dormant identity gate.
            // The joined token query still revalidates ownership, expiry and state.
            await client.query('SELECT id FROM accounts WHERE id = $1 FOR UPDATE',
                [candidate.rows[0].account_id]);

            const result = await client.query(
                `SELECT
                    pr.id AS reset_id,
                    pr.account_id
                 FROM password_reset_tokens pr
                 JOIN accounts a
                   ON a.id = pr.account_id
                 WHERE pr.token_hash = $1
                   AND pr.used_at IS NULL
                   AND pr.expires_at > clock_timestamp()
                   AND a.status = 'active'
                   AND a.deletion_requested_at IS NULL
                   AND a.deactivated_at IS NULL
                   AND pr.account_id = $2
                 FOR UPDATE OF pr, a`,
                [tokenHash, candidate.rows[0].account_id]
            );

            if (result.rowCount === 0) {

                return { rollback: true, status: 400, body: {
                    success: false,
                    error: "Invalid or expired reset token"
                } };
            }

            const reset = result.rows[0];

            const newPasswordHash = await bcrypt.hash(
                newPassword,
                12
            );

            // Consume the locked credential at wall-clock time, after password work.
            const consumed = await client.query(
                `UPDATE password_reset_tokens SET used_at = clock_timestamp()
                 WHERE id = $1 AND account_id = $2 AND token_hash = $3
                   AND used_at IS NULL AND expires_at > clock_timestamp()
                 RETURNING id`, [reset.reset_id, reset.account_id, tokenHash]);
            if (consumed.rowCount !== 1) return { rollback: true, status: 400,
                body: { success: false, error: "Invalid or expired reset token" } };

            const updated = await client.query(
                `UPDATE accounts
                 SET password_hash = $2,
                     auth_version = auth_version + 1,
                     updated_at = NOW()
                 WHERE id = $1`,
                [
                    reset.account_id,
                    newPasswordHash
                ]
            );

            if (updated.rowCount !== 1) throw new Error("RECOVERY_ACCOUNT_WRITE_MISSING");

            // Consume this token and invalidate any other outstanding
            // reset tokens for the same account.
            await client.query(
                `UPDATE password_reset_tokens
                 SET used_at = NOW()
                 WHERE account_id = $1
                   AND used_at IS NULL`,
                [reset.account_id]
            );

            // Log the account out everywhere.
            await client.query(
                `DELETE FROM sessions
                 WHERE account_id = $1`,
                [reset.account_id]
            );

            // Check again after all effects; an expired operation rolls back together.
            const current = await client.query(
                `SELECT id FROM password_reset_tokens
                 WHERE id = $1 AND account_id = $2 AND token_hash = $3
                   AND expires_at > clock_timestamp()`,
                [reset.reset_id, reset.account_id, tokenHash]);
            if (current.rowCount !== 1) return { rollback: true, status: 400,
                body: { success: false, error: "Invalid or expired reset token" } };
            return { status: 200, body: {
                success: true,
                message: "Password reset successfully",
                reauthenticationRequired: true
            } };
        }, "rollback");
        return res.status(outcome.status).json(outcome.body);

    } catch (error) {

        logFailureSafely('api.route',"Reset password error:", error);

        return res.status(500).json({
            success: false,
            error: "Could not reset password"
        });

    }
});




// Reactivate a previously deactivated account
// POST /api/auth/reactivate-account
router.post("/reactivate-account", async (req, res) => {
    const { email, password } = req.body || {};

    if (
        typeof email !== "string" ||
        !email.trim() ||
        typeof password !== "string" ||
        !password
    ) {
        return res.status(400).json({
            success: false,
            error: "Email and password are required"
        });
    }

    const cleanEmail = email.trim().toLowerCase();

    try {
        const outcome = await recoveryTransaction(pool, async client => {

            // Discover the candidate account ID without a row lock. Email can
            // change concurrently; never authorize a different account from this
            // lookup alone. Recheck its identity under the original row lock.
            const candidate = await client.query(
                `SELECT id FROM accounts WHERE email = $1`,
                [cleanEmail]
            );
            if (candidate.rowCount === 0) {
                return { rollback: true, status: 401, body: {
                    success: false,
                    error: "Invalid email or password"
                } };
            }

            // Scoped coordination precedes accounts FOR UPDATE. Dormant while
            // both identity readiness switches remain disabled.
            await acquireCommentV2AccountScopedGate(client, [candidate.rows[0].id]);

            const result = await client.query(
                `SELECT
                    id,
                    password_hash,
                    status,
                    email_verified_at,
                    deletion_requested_at
                 FROM accounts
                 WHERE email = $1
                 FOR UPDATE`,
                [cleanEmail]
            );

            // A reassigned email must not let this request switch lock targets.
            if (result.rowCount === 0 || result.rows[0].id !== candidate.rows[0].id) {

                return { rollback: true, status: 401, body: {
                    success: false,
                    error: "Invalid email or password"
                } };
            }

            const account = result.rows[0];

            const passwordOK = await bcrypt.compare(
                password,
                account.password_hash
            );

            if (!passwordOK) {

                return { rollback: true, status: 401, body: {
                    success: false,
                    error: "Invalid email or password"
                } };
            }

            if (account.status !== "deactivated" || account.deletion_requested_at) {

                return { rollback: true, status: 400, body: {
                    success: false,
                    error: "Account cannot be reactivated"
                } };
            }

            if (!account.email_verified_at) {

                return { rollback: true, status: 403, body: {
                    success: false,
                    error: "Email verification required",
                    verificationRequired: true
                } };
            }

            const updated = await client.query(
                `UPDATE accounts
                 SET status = 'active',
                     deactivated_at = NULL,
                     auth_version = auth_version + 1,
                     updated_at = NOW()
                 WHERE id = $1`,
                [account.id]
            );

            if (updated.rowCount !== 1) throw new Error("RECOVERY_ACCOUNT_WRITE_MISSING");

            // Defensive cleanup in case any old sessions remain.
            await client.query(
                `DELETE FROM sessions
                 WHERE account_id = $1`,
                [account.id]
            );

            return { status: 200, body: {
                success: true,
                message: "Account reactivated successfully",
                loginRequired: true
            } };
        }, "rollback");
        return res.status(outcome.status).json(outcome.body);

    } catch (error) {

        logFailureSafely('api.route',"Reactivate account error:", error);

        return res.status(500).json({
            success: false,
            error: "Could not reactivate account"
        });

    }
});



// Request permanent account deletion
// POST /api/auth/request-deletion
router.post("/request-deletion", requireAuth, async (req, res) => {
    const { currentPassword } = req.body || {};

    if (
        typeof currentPassword !== "string" ||
        !currentPassword
    ) {
        return res.status(400).json({
            success: false,
            error: "Current password is required"
        });
    }

    let rejection;
    const reject = (status, body) => { rejection = Object.assign(new Error("Account change denied"), {status, body}); throw rejection; };

    try {
        await accountWriterTransaction(pool, [req.user.id], async client => {
        const revalidate = await accountWriterTransaction.authorize(client, [req.user.id], {user:req.user});

        const result = await client.query(
            `SELECT password_hash, status
             FROM accounts
             WHERE id = $1
             FOR UPDATE`,
            [req.user.id]
        );

        if (result.rowCount === 0) {
            return reject(404, {
                success: false,
                error: "Account not found"
            });
        }

        const account = result.rows[0];

        const passwordOK = await bcrypt.compare(
            currentPassword,
            account.password_hash
        );

        if (!passwordOK) {
            return reject(401, {
                success: false,
                error: "Current password is incorrect"
            });
        }

        if (account.status !== "active") {
            return reject(400, {
                success: false,
                error: "Account is not active"
            });
        }

        // Check after password hashing/comparison; this transaction then intentionally
        // invalidates its own session and auth version. Do not re-authorize afterward.
        await revalidate();

        const changed = await client.query(
            `UPDATE accounts
             SET status = 'pending_deletion',
                 deletion_requested_at = NOW(),
                 deactivated_at = NULL,
                 auth_version = auth_version + 1,
                 updated_at = NOW()
             WHERE id = $1`,
            [req.user.id]
        );

        if (changed.rowCount !== 1) throw Error("Account change receipt unavailable");
        const revoked = await client.query(
            `DELETE FROM sessions
             WHERE account_id = $1`,
            [req.user.id]
        );

        if (!Number.isSafeInteger(revoked.rowCount) || revoked.rowCount < 1) throw Error("Session revocation receipt unavailable");
        });

        return res.json({
            success: true,
            message: "Account deletion scheduled",
            deletionGracePeriodDays: 30,
            reauthenticationRequired: true
        });

    } catch (error) {
        if (error === rejection) return res.status(error.status).json(error.body);
        if (error.code === "SOCIAL_AUTHORIZATION_DENIED") return res.status(401).json({success:false,error:"Authorization expired"});

        logFailureSafely('api.route',"Request deletion error:", error);

        return res.status(500).json({
            success: false,
            error: "Could not schedule account deletion"
        });

    }
});



// Cancel a pending account deletion
// POST /api/auth/cancel-deletion
router.post("/cancel-deletion", async (req, res) => {
    const { email, password } = req.body || {};

    if (
        typeof email !== "string" ||
        !email.trim() ||
        typeof password !== "string" ||
        !password
    ) {
        return res.status(400).json({
            success: false,
            error: "Email and password are required"
        });
    }

    const cleanEmail = email.trim().toLowerCase();

    try {
        const outcome = await recoveryTransaction(pool, async client => {

            // Discover the candidate account ID without a row lock. Email can
            // change concurrently; never authorize a different account from this
            // lookup alone. Recheck its identity under the original row lock.
            const candidate = await client.query(
                `SELECT id FROM accounts WHERE email = $1`,
                [cleanEmail]
            );
            if (candidate.rowCount === 0) {
                return { rollback: true, status: 401, body: {
                    success: false,
                    error: "Invalid email or password"
                } };
            }

            // Scoped coordination precedes accounts FOR UPDATE. Dormant while
            // both identity readiness switches remain disabled.
            await acquireCommentV2AccountScopedGate(client, [candidate.rows[0].id]);

            const result = await client.query(
                `SELECT
                    id,
                    password_hash,
                    status,
                    deletion_requested_at,
                    email_verified_at,
                    date_of_birth::text AS dob
                 FROM accounts
                 WHERE email = $1
                 FOR UPDATE`,
                [cleanEmail]
            );

            // A reassigned email must not let this request switch lock targets.
            if (result.rowCount === 0 || result.rows[0].id !== candidate.rows[0].id) {

                return { rollback: true, status: 401, body: {
                    success: false,
                    error: "Invalid email or password"
                } };
            }

            const account = result.rows[0];

            const passwordOK = await bcrypt.compare(
                password,
                account.password_hash
            );

            if (!passwordOK) {

                return { rollback: true, status: 401, body: {
                    success: false,
                    error: "Invalid email or password"
                } };
            }

            if (
                account.status !== "pending_deletion" ||
                !account.deletion_requested_at
            ) {

                return { rollback: true, status: 400, body: {
                    success: false,
                    error: "Account is not pending deletion"
                } };
            }

            const graceResult = await client.query(
                `SELECT
                    $1::timestamptz > clock_timestamp() - INTERVAL '30 days'
                    AS within_grace_period`,
                [account.deletion_requested_at]
            );

            if (graceResult.rows[0]?.within_grace_period !== true) {

                return { rollback: true, status: 410, body: {
                    success: false,
                    error: "Account deletion grace period has expired"
                } };
            }

            // D33: accounts closed as under 18 stay closed in V1 (no youth accounts, no parental consent).
            if (ageEligibility.accountAgeStatus(account.dob, ageEligibility.utcToday()) === "ineligible") {
                return { rollback: true, status: 403, body: {
                    success: false, code: "AGE_INELIGIBLE",
                    error: "This account cannot be restored. Basubasa is for people aged 18 or older."
                } };
            }

            if (!account.email_verified_at) {

                return { rollback: true, status: 403, body: {
                    success: false,
                    error: "Email verification required",
                    verificationRequired: true
                } };
            }

            const updated = await client.query(
                `UPDATE accounts
                 SET status = 'active',
                     deletion_requested_at = NULL,
                     deactivated_at = NULL,
                     auth_version = auth_version + 1,
                     updated_at = NOW()
                 WHERE id = $1`,
                [account.id]
            );

            if (updated.rowCount !== 1) throw new Error("RECOVERY_ACCOUNT_WRITE_MISSING");

            // Defensive cleanup of any old sessions.
            await client.query(
                `DELETE FROM sessions
                 WHERE account_id = $1`,
                [account.id]
            );

            const finalGrace = await client.query(
                `SELECT $1::timestamptz > clock_timestamp() - INTERVAL '30 days' AS within_grace_period`,
                [account.deletion_requested_at]);
            if (finalGrace.rows[0]?.within_grace_period !== true) return { rollback: true, status: 410,
                body: {success: false, error: "Account deletion grace period has expired"} };
            return { status: 200, body: {
                success: true,
                message: "Account deletion cancelled",
                loginRequired: true
            } };
        }, "rollback");
        return res.status(outcome.status).json(outcome.body);

    } catch (error) {

        logFailureSafely('api.route',"Cancel deletion error:", error);

        return res.status(500).json({
            success: false,
            error: "Could not cancel account deletion"
        });

    }
});


// Deactivate the logged-in account
// POST /api/auth/deactivate-account
router.post("/deactivate-account", requireAuth, async (req, res) => {
    const { currentPassword } = req.body || {};

    if (
        typeof currentPassword !== "string" ||
        !currentPassword
    ) {
        return res.status(400).json({
            success: false,
            error: "Current password is required"
        });
    }

    let rejection;
    const reject = (status, body) => { rejection = Object.assign(new Error("Account change denied"), {status, body}); throw rejection; };

    try {
        await accountWriterTransaction(pool, [req.user.id], async client => {
        const revalidate = await accountWriterTransaction.authorize(client, [req.user.id], {user:req.user});

        const result = await client.query(
            `SELECT password_hash, status
             FROM accounts
             WHERE id = $1
             FOR UPDATE`,
            [req.user.id]
        );

        if (result.rowCount === 0) {
            return reject(404, {
                success: false,
                error: "Account not found"
            });
        }

        const account = result.rows[0];

        const passwordOK = await bcrypt.compare(
            currentPassword,
            account.password_hash
        );

        if (!passwordOK) {
            return reject(401, {
                success: false,
                error: "Current password is incorrect"
            });
        }

        if (account.status !== "active") {
            return reject(400, {
                success: false,
                error: "Account is not active"
            });
        }

        // Check after password hashing/comparison; this transaction then intentionally
        // invalidates its own session and auth version. Do not re-authorize afterward.
        await revalidate();

        const changed = await client.query(
            `UPDATE accounts
             SET status = 'deactivated',
                 deactivated_at = NOW(),
                 auth_version = auth_version + 1,
                 updated_at = NOW()
             WHERE id = $1`,
            [req.user.id]
        );

        if (changed.rowCount !== 1) throw Error("Account change receipt unavailable");
        const revoked = await client.query(
            `DELETE FROM sessions
             WHERE account_id = $1`,
            [req.user.id]
        );

        if (!Number.isSafeInteger(revoked.rowCount) || revoked.rowCount < 1) throw Error("Session revocation receipt unavailable");
        });

        return res.json({
            success: true,
            message: "Account deactivated successfully",
            reauthenticationRequired: true
        });

    } catch (error) {
        if (error === rejection) return res.status(error.status).json(error.body);
        if (error.code === "SOCIAL_AUTHORIZATION_DENIED") return res.status(401).json({success:false,error:"Authorization expired"});

        logFailureSafely('api.route',"Deactivate account error:", error);

        return res.status(500).json({
            success: false,
            error: "Could not deactivate account"
        });

    }
});


// Change password for the logged-in account
// POST /api/auth/change-password
router.post("/change-password", requireAuth, async (req, res) => {
    const { currentPassword, newPassword } = req.body || {};

    if (
        typeof currentPassword !== "string" ||
        typeof newPassword !== "string"
    ) {
        return res.status(400).json({
            success: false,
            error: "Current password and new password are required"
        });
    }

    if (
        newPassword.length < 8 ||
        Buffer.byteLength(newPassword, "utf8") > 72
    ) {
        return res.status(400).json({
            success: false,
            error: "New password must be 8-72 bytes"
        });
    }

    let rejection;
    const reject = (status, body) => { rejection = Object.assign(new Error("Account change denied"), {status, body}); throw rejection; };

    try {
        await accountWriterTransaction(pool, [req.user.id], async client => {
        const revalidate = await accountWriterTransaction.authorize(client, [req.user.id], {user:req.user});

        const result = await client.query(
            `SELECT password_hash, status
             FROM accounts
             WHERE id = $1
             FOR UPDATE`,
            [req.user.id]
        );

        if (result.rowCount === 0) {
            return reject(404, {
                success: false,
                error: "Account not found"
            });
        }

        const account = result.rows[0];

        if (account.status !== "active") {
            return reject(403, {
                success: false,
                error: "Account is not active"
            });
        }

        const currentPasswordOK = await bcrypt.compare(
            currentPassword,
            account.password_hash
        );

        if (!currentPasswordOK) {
            return reject(401, {
                success: false,
                error: "Current password is incorrect"
            });
        }

        const samePassword = await bcrypt.compare(
            newPassword,
            account.password_hash
        );

        if (samePassword) {
            return reject(400, {
                success: false,
                error: "New password must be different from current password"
            });
        }

        const newPasswordHash = await bcrypt.hash(newPassword, 12);

        // Check after password hashing/comparison; this transaction then intentionally
        // invalidates its own session and auth version. Do not re-authorize afterward.
        await revalidate();

        const changed = await client.query(
            `UPDATE accounts
             SET password_hash = $2,
                 auth_version = auth_version + 1,
                 updated_at = NOW()
             WHERE id = $1`,
            [req.user.id, newPasswordHash]
        );

        // Revoke every refresh session on every device.
        if (changed.rowCount !== 1) throw Error("Account change receipt unavailable");
        const revoked = await client.query(
            `DELETE FROM sessions
             WHERE account_id = $1`,
            [req.user.id]
        );

        if (!Number.isSafeInteger(revoked.rowCount) || revoked.rowCount < 1) throw Error("Session revocation receipt unavailable");
        });

        return res.json({
            success: true,
            message: "Password changed successfully",
            reauthenticationRequired: true
        });

    } catch (error) {
        if (error === rejection) return res.status(error.status).json(error.body);
        if (error.code === "SOCIAL_AUTHORIZATION_DENIED") return res.status(401).json({success:false,error:"Authorization expired"});

        logFailureSafely('api.route',"Change password error:", error);

        return res.status(500).json({
            success: false,
            error: "Could not change password"
        });

    }
});


router.post("/refresh", sessionHandlers.refresh);
// Log out this account from all devices
// POST /api/auth/logout-all
router.post("/logout-all", requireAuth, sessionBound, sessionHandlers.logoutAll);
router.post("/logout", sessionHandlers.logout);
module.exports = router;
