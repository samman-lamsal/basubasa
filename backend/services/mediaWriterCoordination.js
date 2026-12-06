"use strict";
const readiness = require("./identitySchemaReadiness");
const gate = require("./commentV2AccountScopedGate");
const { normalizeAndOrderAccounts } = require("./accountScopedCoordination");

// Call after BEGIN, before media/queue row locks. A discovered owner is only a
// hint: the returned guard MUST check the subsequently locked media row before
// any mutation. No nested transaction, retry, or enlarged lock set is permitted.
async function mediaWriterCoordination(client, mediaId) {
    if (readiness.IDENTITY_SCHEMA_READY !== true || readiness.IDENTITY_WRITERS_READY !== true) {
        return () => {};
    }
    const hint = await client.query(
        "SELECT owner_account_id FROM public.media_assets WHERE id=$1", [mediaId]);
    const owner = hint.rows[0]?.owner_account_id;
    if (hint.rowCount !== 1) throw unavailable();
    const [normalized] = normalizeAndOrderAccounts([owner]);
    await gate(client, [normalized]);
    return media => {
        if (!media || typeof media.owner_account_id !== "string" ||
            media.owner_account_id.toLowerCase() !== normalized) throw unavailable();
    };
}
function unavailable() {
    const error = new Error("Media ownership changed; transaction must roll back");
    error.code = "MEDIA_WRITER_SCOPE_CHANGED";
    return error;
}
module.exports = mediaWriterCoordination;
