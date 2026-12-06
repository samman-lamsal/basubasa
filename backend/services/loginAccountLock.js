"use strict";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function validAccount(a, requireHash) {
    return a && typeof a === "object" &&
        typeof a.id === "string" && UUID.test(a.id) &&
        ["normal", "anonymous"].includes(a.account_type) &&
        typeof a.email === "string" && a.email.length <= 255 &&
        typeof a.status === "string" &&
        ["active", "restricted", "suspended", "banned", "deactivated", "pending_deletion"].includes(a.status) &&
        Number.isSafeInteger(a.auth_version) && a.auth_version >= 0 &&
        (a.email_verified_at === null || typeof a.email_verified_at === "string") &&
        (a.suspended_until === null || typeof a.suspended_until === "string") &&
        (!requireHash || (typeof a.password_hash === "string" && a.password_hash.length > 0));
}
async function lookupLoginAccount(db, email) {
    if (typeof email !== "string" || email.length === 0 || email.length > 255) return null;
    const result = await db.query(
        "SELECT public.basubasa_login_snapshot_v1($1::text) AS account_state", [email]
    );
    if (result?.rowCount !== 1) throw new Error("LOGIN_SNAPSHOT_CONTRACT_ERROR");
    const a = result.rows[0].account_state;
    if (a === null) return null;
    if (!validAccount(a, true)) throw new Error("LOGIN_SNAPSHOT_CONTRACT_ERROR");
    return a;
}
async function lockLoginAccount(db, snapshot) {
    if (!validAccount(snapshot, true)) throw new Error("LOGIN_STATE_INVALID");
    const result = await db.query(
        "SELECT public.basubasa_lock_login_account_v1($1::uuid, $2::text, $3::integer) AS account_state",
        [snapshot.id, snapshot.password_hash, snapshot.auth_version]
    );
    if (result?.rowCount !== 1) throw new Error("LOGIN_LOCK_CONTRACT_ERROR");
    const a = result.rows[0].account_state;
    if (a === null) return null; // admin changed hash/version while bcrypt was running
    if (!validAccount(a, false) || a.id !== snapshot.id ||
        a.account_type !== snapshot.account_type || a.auth_version !== snapshot.auth_version ||
        a.email !== snapshot.email) throw new Error("LOGIN_LOCK_CONTRACT_ERROR");
    return a;
}
module.exports = { lookupLoginAccount, lockLoginAccount };
