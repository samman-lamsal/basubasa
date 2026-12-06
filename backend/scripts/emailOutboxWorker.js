"use strict";
require("dotenv").config();
const pool = require("../db");
const { queueEnabled, decrypt, tokenHash } = require("../services/emailOutbox");
const { compose } = require("../services/email");
const { deliver, isDefiniteThrottle } = require("../services/emailTransport");
const { isSuppressed } = require("../services/emailSuppression");

async function claim() {
    const client = await pool.connect();
    let commitAttempted = false;
    let discardReason;
    try {
        await client.query("BEGIN");
        // An interrupted send has unknown delivery status. Never blindly resend it.
        await client.query(`UPDATE public.basubasa_email_outbox SET state='uncertain',
            error_class='INTERRUPTED_SEND' WHERE state='sending' AND lease_expires_at < now()`);
        const result = await client.query(`
          SELECT * FROM public.basubasa_email_outbox
          WHERE state='queued' AND next_attempt_at <= now()
          ORDER BY next_attempt_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`);
        if (!result.rowCount) {
            commitAttempted = true;
            await client.query("COMMIT");
            return null;
        }
        const row = result.rows[0];
        await client.query(`UPDATE public.basubasa_email_outbox
          SET state='sending', lease_expires_at=now()+interval '90 seconds'
          WHERE id=$1`, [row.id]);
        commitAttempted = true;
        await client.query("COMMIT");
        return row;
    } catch (error) {
        // A failed COMMIT has unknown outcome even if ROLLBACK succeeds.
        // Never send a claimed message unless the claim commit was acknowledged.
        if (commitAttempted) discardReason = error;
        try { await client.query("ROLLBACK"); }
        catch (rollbackError) { discardReason = rollbackError; }
        throw error;
    } finally { client.release(discardReason); }
}

async function stillValid(row, payload) {
    if (row.kind === 'email-change-notice') return true;
    const token = payload?.token;
    if (typeof token !== 'string' || !/^[a-f0-9]{64}$/i.test(token)) return false;
    const hash = tokenHash(token);
    if (row.kind === 'verification') {
        const r = await pool.query(`SELECT 1 FROM email_verification_tokens t
            JOIN accounts a ON a.id=t.account_id WHERE t.account_id=$1
            AND t.token_hash=$2 AND t.used_at IS NULL AND t.expires_at>now()
            AND a.email=$3 AND a.email_verified_at IS NULL AND a.status='active'`,
            [row.account_id, hash, row.recipient]);
        return r.rowCount > 0;
    }
    if (row.kind === 'password-reset') {
        const r = await pool.query(`SELECT 1 FROM password_reset_tokens t
            JOIN accounts a ON a.id=t.account_id WHERE t.account_id=$1
            AND t.token_hash=$2 AND t.used_at IS NULL AND t.expires_at>now()
            AND a.email=$3 AND a.status='active'`,
            [row.account_id, hash, row.recipient]);
        return r.rowCount > 0;
    }
    if (row.kind === 'email-change-proof') {
        const r = await pool.query(`SELECT 1 FROM email_change_requests t
            JOIN accounts a ON a.id=t.account_id WHERE t.account_id=$1
            AND t.token_hash=$2 AND t.used_at IS NULL AND t.expires_at>now()
            AND t.new_email=$3 AND a.email=t.original_email AND a.auth_version=t.account_auth_version
            AND a.status IN ('active','restricted')`,
            [row.account_id, hash, row.recipient]);
        return r.rowCount > 0;
    }
    return false;
}
async function mark(id, state, extra = {}) {
    const result = await pool.query(`UPDATE public.basubasa_email_outbox
      SET state=$2, lease_expires_at=NULL,
      attempts=attempts+1,
      provider=$3, provider_message_id=$4, error_class=$5,
      sent_at=CASE WHEN $2='sent' THEN now() ELSE sent_at END,
      next_attempt_at=CASE WHEN $2='queued' THEN now()+interval '10 minutes'
        ELSE next_attempt_at END WHERE id=$1 AND state='sending'`,
        [id, state, extra.provider || null, extra.id || null, extra.error || null]);
    if (result.rowCount !== 1) {
        throw Object.assign(new Error('Outbox state update was not confirmed'),
            { code: 'OUTBOX_STATE_UPDATE_UNCONFIRMED' });
    }
}
async function one() {
    const row = await claim();
    if (!row) return false;
    let payload;
    try { payload = decrypt(row); } catch (_) {
        await mark(row.id, "failed", { error: "DECRYPT_FAILED" });
        return true;
    }
    if (!(await stillValid(row, payload))) {
        await mark(row.id, "cancelled", { error: "PROOF_EXPIRED_OR_REVOKED" });
        return true;
    }
    if (process.env.BASUBASA_EMAIL_SUPPRESSION_ENABLED === "1") {
        // Fail closed on suppression-DB errors: do not send without a valid check.
        if (await isSuppressed(pool, row.recipient)) {
            await mark(row.id, "cancelled", { error: "RECIPIENT_SUPPRESSED" });
            return true;
        }
    }
    let receipt;
    try {
        receipt = await deliver(compose(row.kind, row.recipient, payload));
        if (receipt.skipped) throw new Error("DELIVERY_NOT_EXECUTED");
    } catch (error) {
        if (isDefiniteThrottle(error) && row.attempts < 4) {
            await mark(row.id, "queued", { error: "PROVIDER_THROTTLED" });
        } else {
            // Network errors and unknown responses might already have sent mail.
            // Manual review or a new user-initiated request is safer than duplicate delivery.
            await mark(row.id, "uncertain", { error: "PROVIDER_RESULT_UNCERTAIN" });
        }
        return true;
    }
    // A persistence failure after provider acceptance is not a provider
    // rejection. Propagate it without classifying it for retry/fallback.
    // Existing interrupted-send recovery retains the uncertain outcome.
    await mark(row.id, "sent", receipt);
    return true;
}
async function main() {
    if (!queueEnabled() || process.env.NODE_ENV === "test") {
        throw new Error("OUTBOX_WORKER_REQUIRES_EXPLICIT_NONTEST_OPT_IN");
    }
    let count = 0;
    const max = Math.max(1, Math.min(50, Number(process.env.BASUBASA_EMAIL_WORKER_BATCH || 8) || 8));
    for (let i = 0; i < max; i++) {
        if (!await one()) break;
        count++;
        if (i < max - 1) await new Promise(resolve => setTimeout(resolve, 1100));
    }
    console.log(`Basubasa email worker processed ${count} job(s)`);
}
if (require.main === module) {
    main().catch(err => { console.error("Email worker failed:", err.code || err.name || "ERROR");
        process.exitCode = 1; }).finally(() => pool.end());
}
module.exports = { one, stillValid, claim, main };
