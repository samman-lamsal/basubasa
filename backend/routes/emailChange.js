"use strict";
const {logError:logFailureSafely}=require('../services/safeErrorLog');


const express = require("express");
const bcrypt = require("bcrypt");
const crypto = require("node:crypto");
const { rateLimit } = require("express-rate-limit");
const pool = require("../db");
const acquireCommentV2AccountScopedGate = require("../services/commentV2AccountScopedGate");
const requireAuth = require("../middleware/auth");
const rightsReviewTransaction = require("../services/rightsReviewTransaction");
const { authorize: authorizeAccount } = require("../services/accountWriterTransaction");
const { sendEmailChangeVerification, sendEmailChangeNotice } = require("../services/email");
const { queueEnabled, queueEmailTx } = require("../services/emailOutbox");

const router = express.Router();
const limited = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 30,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    skip: () => process.env.NODE_ENV === "test",
    message: { success: false, error: "Too many requests. Try again later." }
});

const TOKEN_RE = /^[a-f0-9]{64}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const genericRequest = {
    success: true,
    message: "If this email can be used, a confirmation message will be sent."
};
const invalidToken = {
    success: false,
    error: "Invalid or expired email-change token"
};

router.post("/request", requireAuth, limited, async (req, res) => {
    res.set("Cache-Control", "no-store");
    const { newEmail, currentPassword } = req.body || {};
    if (typeof newEmail !== "string" ||
        newEmail.trim().length > 255 ||
        !EMAIL_RE.test(newEmail.trim()) ||
        typeof currentPassword !== "string" ||
        currentPassword.length === 0 ||
        currentPassword.length > 1024) {
        return res.status(400).json({ success: false, error: "Valid new email and current password required" });
    }

    const nextEmail = newEmail.trim().toLowerCase();
    let account;
    try {
        const result = await pool.query(
            `SELECT id, email, password_hash, auth_version, email_verified_at, status
             FROM accounts WHERE id = $1`, [req.user.id]
        );
        account = result.rows[0];
        if (!account || !account.email || !account.email_verified_at ||
            !["active", "restricted"].includes(account.status)) {
            return res.status(403).json({ success: false, error: "Account not eligible for email change" });
        }
        const correct = await bcrypt.compare(currentPassword, account.password_hash);
        if (!correct) {
            return res.status(403).json({ success: false, error: "Invalid current password" });
        }
        if (account.email === nextEmail) {
            return res.status(400).json({ success: false, error: "New email must be different" });
        }
    } catch (error) {
        logFailureSafely('api.route',"Email change authentication failure:", error);
        return res.status(500).json({ success: false, error: "Could not start email change" });
    }

    const token = crypto.randomBytes(32).toString("hex");
    const hash = crypto.createHash("sha256").update(token).digest("hex");
    let outcome;
    try {
        outcome = await rightsReviewTransaction(pool, async client => {
        await acquireCommentV2AccountScopedGate(client, [req.user.id]);
        const revalidate = await authorizeAccount(client,[req.user.id],{
            user:req.user,allowRestricted:true
        });
        const lockedResult = await client.query(
            `SELECT email, password_hash, auth_version, email_verified_at, status
             FROM accounts WHERE id = $1 FOR UPDATE`, [req.user.id]
        );
        const locked = lockedResult.rows[0];
        if (!locked || locked.email !== account.email ||
            locked.password_hash !== account.password_hash ||
            locked.auth_version !== account.auth_version ||
            !locked.email_verified_at ||
            !["active", "restricted"].includes(locked.status)) {
            return {abort:true,status:409,error:"Account changed. Please retry."};
        }
        const taken = await client.query(
            `SELECT 1 FROM accounts WHERE email = $1 LIMIT 1`, [nextEmail]
        );
        if (taken.rowCount) {
            return {abort:true,status:202,generic:true};
        }
        const limits = await client.query(
            `SELECT COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '10 minutes')::int AS recent,
                    COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '24 hours')::int AS daily
             FROM email_change_requests WHERE account_id = $1`, [req.user.id]
        );
        if (!Number.isSafeInteger(limits.rows[0]?.recent) || limits.rows[0].recent < 0 ||
            !Number.isSafeInteger(limits.rows[0]?.daily) || limits.rows[0].daily < 0) {
            throw new Error("EMAIL_CHANGE_THROTTLE_UNAVAILABLE");
        }
        if (limits.rows[0].recent > 0 || limits.rows[0].daily >= 5) {
            return {abort:true,status:429,error:"Please wait before trying another email change"};
        }
        await client.query(
            `UPDATE email_change_requests SET used_at = NOW()
             WHERE account_id = $1 AND used_at IS NULL`, [req.user.id]
        );
        const inserted = await client.query(
            `INSERT INTO email_change_requests
             (account_id, original_email, new_email, token_hash, account_auth_version, expires_at)
             VALUES ($1,$2,$3,$4,$5,NOW() + INTERVAL '30 minutes')`,
            [req.user.id, account.email, nextEmail, hash, account.auth_version]
        );
        if (inserted.rowCount !== 1) throw new Error("EMAIL_CHANGE_REQUEST_WRITE_MISSING");
        if (queueEnabled()) {
            await queueEmailTx(client, "email-change-proof", req.user.id, nextEmail,
                { token });
        }
        await revalidate();
        return {abort:false};
        },'abort');
    } catch (error) {
        logFailureSafely('api.route',"Email change request failure:", error);
        const denied=error.code==='SOCIAL_AUTHORIZATION_DENIED';
        return res.status(denied?401:500).json({success:false,
            error:denied?'Session no longer valid':'Could not start email change'});
    }
    if(outcome.abort)return res.status(outcome.status).json(
        outcome.generic?genericRequest:{success:false,error:outcome.error});

    if (queueEnabled()) return res.status(202).json(genericRequest);
    try {
        await sendEmailChangeVerification(nextEmail, token);
    } catch (error) {
        logFailureSafely('api.route',"Email change delivery failure:", error);
        await pool.query(
            `UPDATE email_change_requests SET used_at = NOW()
             WHERE token_hash = $1 AND used_at IS NULL`, [hash]
        ).catch(error => logFailureSafely('api.route',"Email change invalidation failure:", error));
        return res.status(503).json({ success: false, error: "Could not send confirmation email. Retry later." });
    }
    return res.status(202).json(genericRequest);
});

router.post("/confirm", limited, async (req, res) => {
    res.set("Cache-Control", "no-store");
    const token = req.body?.token;
    if (typeof token !== "string" || !TOKEN_RE.test(token)) {
        return res.status(400).json(invalidToken);
    }
    const hash = crypto.createHash("sha256").update(token).digest("hex");
    let oldEmail;
    let newEmail;
    let outcome;
    try {
        outcome=await rightsReviewTransaction(pool,async client=>{
        // Token-to-account discovery is a non-locking read. The token and
        // account state are revalidated under row locks below.
        const candidate = await client.query(
            `SELECT account_id FROM email_change_requests WHERE token_hash = $1`, [hash]
        );
        if (!candidate.rowCount) {
            return {abort:true,invalid:true};
        }
        // Coordinate this exact account before acquiring its row lock.
        // The scoped gate is an inert no-op while readiness fences are closed.
        // The request-row lookup below revalidates token/account ownership.
        const accountId = candidate.rows[0].account_id;
        await acquireCommentV2AccountScopedGate(client, [accountId]);
        const accountResult = await client.query(
            `SELECT email, auth_version, email_verified_at, status
             FROM accounts WHERE id = $1 FOR UPDATE`, [accountId]
        );
        const account = accountResult.rows[0];
        const pending = await client.query(
            `SELECT original_email, new_email, account_auth_version
             FROM email_change_requests
             WHERE token_hash = $1 AND account_id = $2
               AND used_at IS NULL AND expires_at > clock_timestamp()
             FOR UPDATE`, [hash, accountId]
        );
        const request = pending.rows[0];
        if (!account || !request || !account.email_verified_at ||
            !["active", "restricted"].includes(account.status) ||
            account.email !== request.original_email ||
            account.auth_version !== request.account_auth_version) {
            return {abort:true,invalid:true};
        }
        oldEmail = account.email;
        newEmail = request.new_email;
        const updated = await client.query(
            `UPDATE accounts
             SET email = $1, email_verified_at = NOW(),
                 auth_version = auth_version + 1, updated_at = NOW()
             WHERE id = $2`, [newEmail, accountId]
        );
        if (updated.rowCount !== 1) throw new Error("EMAIL_CHANGE_ACCOUNT_WRITE_MISSING");
        await client.query(`DELETE FROM sessions WHERE account_id = $1`, [accountId]);
        const consumed = await client.query(
            `UPDATE email_change_requests SET used_at = NOW()
             WHERE account_id = $1 AND used_at IS NULL`, [accountId]
        );
        if (!Number.isSafeInteger(consumed.rowCount) || consumed.rowCount < 1) {
            throw new Error("EMAIL_CHANGE_TOKEN_WRITE_MISSING");
        }
        await client.query(
            `UPDATE password_reset_tokens SET used_at = NOW()
             WHERE account_id = $1 AND used_at IS NULL`, [accountId]
        );
        await client.query(
            `UPDATE email_verification_tokens SET used_at = NOW()
             WHERE account_id = $1 AND used_at IS NULL`, [accountId]
        );
        if (queueEnabled()) {
            await queueEmailTx(client, "email-change-notice", accountId, oldEmail,
                { newEmail });
        }
        // The request row remains locked. Expiry while waiting for session
        // deletion or the outbox rolls back the entire account change.
        const current = await client.query(
            `SELECT 1 FROM email_change_requests
             WHERE token_hash = $1 AND account_id = $2 AND used_at IS NOT NULL
               AND expires_at > clock_timestamp()`, [hash, accountId]);
        if (current.rowCount !== 1) return {abort:true,invalid:true};
        return {abort:false};
        },'abort');
    } catch (error) {
        if (error.code !== "23505") logFailureSafely('api.route',"Confirm email change failure:", error);
        return res.status(error.code === "23505" ? 400 : 500).json(
            error.code === "23505" ? invalidToken :
                { success: false, error: "Could not confirm email change" }
        );
    }
    if(outcome.abort)return res.status(400).json(invalidToken);
    try {
        if (!queueEnabled()) await sendEmailChangeNotice(oldEmail, newEmail);
    } catch (error) {
        logFailureSafely('api.route',"Old email security notification failed:", error);
        // Account update is committed; never undo it due to mail delivery.
    }
    return res.json({ success: true, message: "Email changed. Please sign in again." });
});

module.exports = router;
