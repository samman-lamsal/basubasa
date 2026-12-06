"use strict";

// Q5G5G1 experimental coordination hook. Neither readiness flag may be
// activated until all affected writers and installed SQL definitions use an
// independently accepted common protocol. This hook must NEVER be called after
// a row lock: it is used as the first statement after BEGIN.
const readiness = require("./identitySchemaReadiness");

async function acquireCommentV2CoordinationGate(client) {
    // BOTH source-level gates are currently false; this function has no SQL
    // effect on today's V1/closed-gate backend.
    if (readiness.IDENTITY_SCHEMA_READY !== true ||
        readiness.IDENTITY_WRITERS_READY !== true) return;
    // A global key does not coordinate with account-scoped writers. Refuse this
    // unconverted path instead of creating an incompatible lock hierarchy.
    // Closed V1 behavior above is unchanged. Convert each caller only after its
    // complete account/row/cascade set and nested transactions are reviewed.
    const error = new Error("Writer coordination is not ready");
    error.code = "WRITER_COORDINATION_NOT_READY";
    throw error;
}

module.exports = acquireCommentV2CoordinationGate;
