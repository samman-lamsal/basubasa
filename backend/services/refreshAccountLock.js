"use strict";

/*
 * Phase 2D17E REVIEW-ONLY module. A separately reviewed PostgreSQL function
 * must lock the account first within the caller's refresh transaction.
 * Never return to the session-first behavior if the function is unavailable.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HASH = /^[0-9a-f]{64}$/;
const STATES = new Set([
    "active", "restricted", "suspended", "deactivated", "pending_deletion", "banned"
]);

function validTimestamp(value) {
    return value === null ||
        (typeof value === "string" && Number.isFinite(Date.parse(value)));
}

async function lockRefreshAccount(client, refreshTokenHash) {
    if (typeof refreshTokenHash !== "string" || !HASH.test(refreshTokenHash)) {
        throw new Error("REFRESH_LOCK_INVALID_HASH");
    }
    const result = await client.query(
        "SELECT public.basubasa_lock_refresh_account_v1($1::text) AS account_state",
        [refreshTokenHash]
    );
    if (result?.rowCount !== 1 || !result.rows?.[0] ||
        !Object.hasOwn(result.rows[0], "account_state")) {
        throw new Error("REFRESH_LOCK_INVALID_RESULT");
    }
    const account = result.rows[0].account_state;
    if (account === null) return null; // no live session for this opaque token
    if (!account || typeof account !== "object" || Array.isArray(account) ||
        !UUID.test(account.id) ||
        !["normal", "anonymous"].includes(account.account_type) ||
        !STATES.has(account.status) ||
        !Number.isSafeInteger(account.auth_version) ||
        account.auth_version < 0 ||
        !validTimestamp(account.suspended_until) ||
        !validTimestamp(account.email_verified_at)) {
        throw new Error("REFRESH_LOCK_INVALID_RESULT");
    }
    return account;
}

module.exports = { lockRefreshAccount };
