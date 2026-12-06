"use strict";
const { invoke } = require('./sessionCapability');
const { isUuid } = require('./accessTokenPolicy');

// Review-only overlay. Requires the signed, session-bound capability proposal.
// Never fall back to a direct UPDATE or infer expiration from the Node clock.
async function normalizeExpiredSuspension(db, accountId, account, sessionId) {
    if (!account || account.status !== "suspended") return account;
    // Legacy sessionless tokens cannot request account-locking normalization.
    if (!isUuid(sessionId)) return account;
    const result = await invoke(db, 'normalize', [accountId,sessionId,account.auth_version]);
    const state = result?.account;
    const nullableTimestamp = value => value === null ||
        (typeof value === "string" && Number.isFinite(Date.parse(value)));
    if (result?.outcome !== 'ok' || !state || typeof state !== "object" ||
        typeof state.status !== "string" || !state.status ||
        !Object.hasOwn(state, "suspended_until") ||
        !Object.hasOwn(state, "email_verified_at") ||
        !nullableTimestamp(state.suspended_until) ||
        !nullableTimestamp(state.email_verified_at) ||
        !Number.isSafeInteger(state.auth_version) || state.auth_version < 0 ||
        state.auth_version !== account.auth_version ||
        !["normal", "anonymous"].includes(state.account_type) ||
        state.account_type !== account.account_type ||
        (state.status === "active" && state.suspended_until !== null)) {
        // Missing/corrupt state or concurrent credential change cannot authorize.
        // Database errors propagate separately, retaining SQLSTATE for operators.
        throw new Error("SUSPENSION_STATE_INVALID_OR_CHANGED");
    }
    return { ...account, status: state.status,
        suspended_until: state.suspended_until,
        email_verified_at: state.email_verified_at };
}

module.exports = { normalizeExpiredSuspension };
