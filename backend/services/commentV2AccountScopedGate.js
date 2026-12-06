"use strict";
// Q5G5G8 review candidate only. Never enable source readiness gates while
// unconverted JS/SQL writers use the incompatible global advisory protocol.
const readiness = require("./identitySchemaReadiness");
const { acquireAccountScopedLocks } = require("./accountScopedCoordination");

async function acquireCommentV2AccountScopedGate(client, accountIds) {
    // With source flags false this has no SQL effect and preserves V1 behavior.
    if (readiness.IDENTITY_SCHEMA_READY !== true ||
        readiness.IDENTITY_WRITERS_READY !== true) return;
    return acquireAccountScopedLocks(client, accountIds);
}
module.exports = acquireCommentV2AccountScopedGate;
