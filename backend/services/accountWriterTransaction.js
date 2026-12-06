"use strict";
const gate = require("./commentV2AccountScopedGate");
const { normalizeAndOrderAccounts } = require("./accountScopedCoordination");
const { isUuid } = require("./accessTokenPolicy");
const { signedRead } = require("./readCapability");

function authorizationDenied() {
    return Object.assign(new Error("Mutation authorization is no longer valid"), {
        code: "SOCIAL_AUTHORIZATION_DENIED", status: 401
    });
}

// Shared authorization phase for an already-owned transaction. The caller must
// retain its locks and call the returned check immediately before COMMIT.
function prepareAuthorization(ids, authorization) {
    // Existing non-HTTP/internal callers retain their contract. HTTP callers
    // must explicitly supply the actor established by requireAuth, never a body.
    let actor;
    if (authorization !== undefined) {
        const user = authorization?.user;
        if (!user || !isUuid(user.id) || !isUuid(user.sessionId) ||
            !Number.isSafeInteger(user.authVersion) || user.authVersion < 0 ||
            !["normal", "anonymous"].includes(user.accountType) ||
            !ids.includes(user.id.toLowerCase()) ||
            (authorization.allowRestricted !== undefined && typeof authorization.allowRestricted !== "boolean") ||
            (authorization.accountType !== undefined && !["normal", "anonymous"].includes(authorization.accountType))) {
            throw authorizationDenied();
        }
        actor = Object.freeze({ ...user, id: user.id.toLowerCase(), sessionId: user.sessionId.toLowerCase() });
    }
    return async client => {
        const revalidate = async () => {
            if (!actor) return;
            const state = await signedRead(client, { user: actor, operation: "account" });
            const account = state?.account;
            if (state?.outcome !== "ok" || !account || account.auth_version !== actor.authVersion ||
                account.account_type !== actor.accountType || !account.email_verified_at ||
                !(authorization.allowRestricted === true ? ["active", "restricted"] : ["active"]).includes(account.status) ||
                (authorization.accountType !== undefined && account.account_type !== authorization.accountType)) {
                throw authorizationDenied();
            }
        };
        if (actor) {
            // Same sorted account set used by follow/block/privacy writers.
            // NO KEY UPDATE fences lifecycle changes but permits FK KEY SHARE
            // checks for notifications. Missing privileges fail closed; no grant
            // or direct session-table fallback is inferred here.
            const held = await client.query(`SELECT id FROM public.accounts
                WHERE id = ANY($1::uuid[]) ORDER BY id FOR NO KEY UPDATE`, [ids]);
            if (!held.rows.some(row => row.id === actor.id)) throw authorizationDenied();
            const session = await client.query(
                "SELECT id FROM public.basubasa_lock_session_for_share($1::uuid,$2::uuid)",
                [actor.sessionId, actor.id]);
            if (session.rowCount !== 1 || session.rows[0]?.id !== actor.sessionId) throw authorizationDenied();
            await revalidate();
        }
        return revalidate;
    };
}

// Owns one whole transaction. Never call from an existing transaction or pass a
// checked-out client as pool. Work must return data, not send a success response.
// The complete account set is fixed before work; nested acquisition is forbidden.
async function accountWriterTransaction(pool, accountIds, work, authorization) {
    const ids = normalizeAndOrderAccounts(accountIds);
    const authorize = prepareAuthorization(ids, authorization);
    if (!pool || typeof pool.connect !== "function" || typeof work !== "function") {
        throw new TypeError("Pool and transaction callback required");
    }
    const client = await pool.connect();
    let began = false, commitAttempted = false, committed = false;
    let failure, original;
    try {
        await client.query("BEGIN");
        began = true;
        await gate(client, ids);
        const revalidate = await authorize(client);
        const result = await work(client);
        // Wall-clock expiry can pass while a target lock is awaited. Never use
        // BEGIN's timestamp or a middleware result as the final authorization.
        await revalidate();
        commitAttempted = true;
        await client.query("COMMIT");
        committed = true;
        return result;
    } catch (error) {
        original = error;
        // A lost COMMIT acknowledgement is ambiguous. Never replay work or
        // issue a misleading ROLLBACK; discard the connection for reconciliation.
        if (!began || (commitAttempted && !committed)) failure = error;
        if (began && !commitAttempted) {
            try { await client.query("ROLLBACK"); } catch (rollbackError) { failure = rollbackError; }
        }
        throw error;
    } finally {
        // Destroy an unrecoverable pooled connection rather than reuse a possibly
        // open transaction. Never replace the original application error.
        try { client.release(failure); } catch (releaseError) { if (!original) throw releaseError; }
    }
}
module.exports = accountWriterTransaction;

// For existing specialized transaction owners (report intake); never begins,
// commits, rolls back or releases their connection. No UUID-only authorization.
module.exports.authorize = (client, accountIds, authorization) => {
    if (authorization === undefined) throw authorizationDenied();
    return prepareAuthorization(normalizeAndOrderAccounts(accountIds), authorization)(client);
};
