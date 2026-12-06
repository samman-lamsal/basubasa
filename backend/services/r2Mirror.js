 "use strict";
const {logError:logFailureSafely}=require('./safeErrorLog');


const r2 = require("./r2Storage");

// SOURCE-LEVEL FENCE. An environment variable alone must never activate the
// legacy mirror writer. Local uploads remain authoritative. The new mirror
// journal is REVIEW ONLY and has no approved production grants or cutover.
// DO NOT flip this constant; replace this writer after full acceptance.
const MIRROR_JOURNAL_RELEASE_APPROVED_IN_SOURCE = false;


/*
 * Transitional R2 mirroring.
 *
 * Local media remains the source of truth.
 * Enable explicitly after testing.
 *
 * R2 objects remain private.
 */
async function mirrorUploadedMedia({
    kind,
    key,
    filePath,
    contentType
}) {
    if (process.env.BASUBASA_R2_MIRROR !== "1") {
        return false;
    }
    if (!MIRROR_JOURNAL_RELEASE_APPROVED_IN_SOURCE) {
        // Explicit opt-in is no longer enough: the historical path had no
        // pre-PUT durable reservation and could leave untracked R2 objects.
        // A failed optional mirror must NEVER undo the local upload.
        return false;
    }

    try {
        const uploaded = await r2.uploadFile({
            kind,
            key,
            filePath,
            contentType
        });

        const remote = await r2.headObject({
            kind,
            key
        });

        if (
            Number(remote.ContentLength) !==
            uploaded.sizeBytes
        ) {
            throw new Error("R2 size verification failed");
        }

        console.log(
            "R2 mirror verified:",
            kind,
            key
        );

        return true;
    } catch (error) {
        /*
         * Never destroy a successful local upload
         * because an optional mirror failed.
         */
        logFailureSafely('api.service',
            "R2 mirror failed:",
            kind,
            error.name
        );

        return false;
    }
}

module.exports = mirrorUploadedMedia;
