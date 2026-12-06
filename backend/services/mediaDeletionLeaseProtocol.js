"use strict";

// Pure, offline contract for a FUTURE sealed media-delete worker. This module
// never authorizes object I/O. Actual admission fencing, database changes and
// R2/local deletion must be designed and accepted separately. In particular,
// an expired lease is NOT proof that deletion was never started.
const STATES = Object.freeze({
    SEALED: "sealed",
    DELETING: "deleting",
    DELETED: "deleted",
    QUARANTINED: "quarantined",
    UNCERTAIN: "uncertain"
});
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function fail(message) {
    const error = new Error(message);
    error.code = "MEDIA_DELETE_LEASE_REJECTED";
    throw error;
}

function change(lease, event, { token, now, objectAbsentVerified = false } = {}) {
    if (!lease || !Object.values(STATES).includes(lease.state)) fail("Unknown lease state");
    if (!Number.isFinite(now)) fail("Trusted current epoch milliseconds required");

    if (event === "BEGIN_DELETE") {
        if (lease.state !== STATES.SEALED) fail("Lease not sealed");
        if (!UUID.test(token || "")) fail("Unique lease token required");
        if (lease.token) fail("Existing lease token");
        return Object.freeze({
            ...lease,
            state: STATES.DELETING,
            token: token.toLowerCase(),
            lastTransitionAt: now
        });
    }

    if (event === "QUARANTINE") {
        if (lease.state === STATES.QUARANTINED) {
            return lease; // Idempotent
        }
        if (lease.state !== STATES.SEALED) {
            fail("Cannot quarantine unsealed lease; deletion may already be in-flight or complete");
        }
        return Object.freeze({
            ...lease,
            state: STATES.QUARANTINED,
            token: null,
            lastTransitionAt: now
        });
    }

    if (event === "MARK_DELETED") {
        if (lease.state !== STATES.DELETING || token !== lease.token) fail("Lease token mismatch");
        if (!objectAbsentVerified) fail("Independent object-absence verification required");
        return Object.freeze({
            ...lease,
            state: STATES.DELETED,
            token: null,
            lastTransitionAt: now
        });
    }

    if (event === "RECOVER_AMBIGUOUS" || event === "DELETE_IO_FAILED") {
        if (lease.state !== STATES.DELETING || token !== lease.token) fail("Lease token mismatch");
        // External I/O may already have happened. A pre-I/O QUARANTINED
        // state would falsely suggest evidence can still be preserved.
        // UNCERTAIN cannot admit retained-evidence writes or reopen media.
        return Object.freeze({
            ...lease,
            state: STATES.UNCERTAIN,
            token: null,
            lastTransitionAt: now
        });
    }

    fail("Unknown or forbidden deletion transition");
}

module.exports = Object.freeze({ STATES, change });
