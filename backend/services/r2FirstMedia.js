"use strict";

const r2 = require("./r2Storage");
const {refuseLegacyR2Write} = require("./r2LegacyWriterFence");

async function uploadVerified({ kind, key, filePath, contentType }) {
    // Second guard so no caller can bypass the check with a mocked transport.
    refuseLegacyR2Write("r2FirstMedia.uploadVerified");
    const result = await r2.uploadFile({ kind, key, filePath, contentType });
    const remote = await r2.headObject({ kind, key });
    if (Number(remote.ContentLength) !== result.sizeBytes) {
        throw new Error("R2 uploaded object size verification failed");
    }
    return result;
}

// HARD RELEASE FENCE: a row-count check on media_assets does not prove that
// an R2 object is safe to delete. Uploads can race DB transactions and other
// media writers, and keys can be reused or overwritten outside this table.
// In particular, this error-cleanup path has no deletion seal, immutable
// bucket/object identity, rights/evidence admission or crash-safe outbox.
// Never remove it by flipping an environment flag. Orphans remain private
// until a separately reviewed reconciliation worker is accepted.
async function cleanupUnreferenced(objects) {
    if (!Array.isArray(objects) || !objects.length) return;
    // Do not query the database or touch object storage: even a successful
    // count=0 check would be a time-of-check/time-of-use deletion race.
    console.warn("Uncommitted R2 upload cleanup deferred: lease protocol unaccepted");
    return "DEFERRED_PHYSICAL_DELETE_LEASE_REQUIRED";
}

module.exports = { uploadVerified, cleanupUnreferenced };
