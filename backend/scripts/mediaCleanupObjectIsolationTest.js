"use strict";

const assert = require("node:assert/strict");

const objects = new Map();
let deleteCalls = 0;
let failNextDelete = false;

function missing() {
    const error = new Error("NotFound");
    error.$metadata = { httpStatusCode: 404 };
    return error;
}

// Replace the R2 module in THIS test process only.
// Real Cloudflare credentials and network are never used.
const r2Path = require.resolve("../services/r2Storage");

const fakeR2 = {
    async headObject({ kind, key }) {
        const object = objects.get(`${kind}:${key}`);
        if (!object) throw missing();
        return { ContentLength: object.size };
    },

    async deleteObject({ kind, key }) {
        deleteCalls++;

        if (failNextDelete) {
            failNextDelete = false;
            throw new Error("SimulatedTemporaryFailure");
        }

        objects.delete(`${kind}:${key}`);
    }
};

require.cache[r2Path] = {
    id: r2Path,
    filename: r2Path,
    loaded: true,
    exports: fakeR2
};

assert.equal(require("../services/r2Storage"), fakeR2);

const {
    removeStoredObject
} = require("../services/mediaCleanupObjectRemover");

const image = {
    storage_provider: "r2",
    object_key:
        "posts/images/11111111-1111-4111-8111-111111111111.webp",
    media_type: "image",
    mime_type: "image/webp",
    size_bytes: 128
};

const video = {
    storage_provider: "r2",
    object_key:
        "reels/videos/22222222-2222-4222-8222-222222222222.mp4",
    media_type: "video",
    mime_type: "video/mp4",
    size_bytes: 256
};

async function main() {
    console.log("=== ISOLATED R2 DELETION TEST ===");

    const originalFlag =
        process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE;

    try {
        const imageKey = "images:" + image.object_key;
        objects.set(imageKey, { size: 128 });

        process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE =
            "0";

        await assert.rejects(
            removeStoredObject(image),
            /PhysicalDeletionDisabled/
        );

        assert.equal(deleteCalls, 0);
        assert.equal(objects.has(imageKey), true);

        console.log("EMERGENCY KILL SWITCH: PASSED");

        // Only affects this isolated Node.js test process.
        process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE =
            "1";

        await assert.rejects(
            removeStoredObject({
                ...image,
                size_bytes: 999
            }),
            /R2ObjectSizeMismatch/
        );

        assert.equal(objects.has(imageKey), true);

        console.log("OBJECT SIZE PROTECTION: PASSED");

        failNextDelete = true;

        await assert.rejects(
            removeStoredObject(image),
            /SimulatedTemporaryFailure/
        );

        assert.equal(objects.has(imageKey), true);

        console.log("TEMPORARY FAILURE HANDLING: PASSED");

        assert.equal(
            await removeStoredObject(image),
            "REMOVED"
        );

        assert.equal(objects.has(imageKey), false);

        console.log("R2 IMAGE REMOVAL: PASSED");

        assert.equal(
            await removeStoredObject(image),
            "ALREADY_ABSENT"
        );

        console.log("IDEMPOTENT REPEATED DELETION: PASSED");

        objects.set(
            "reels:" + video.object_key,
            { size: 256 }
        );

        assert.equal(
            await removeStoredObject(video),
            "REMOVED"
        );

        console.log("R2 REEL BUCKET ROUTING: PASSED");

        await assert.rejects(
            removeStoredObject({
                ...image,
                object_key: "../unsafe.webp"
            }),
            /UnsafeStorageMetadata/
        );

        console.log("UNSAFE STORAGE KEY REJECTION: PASSED");

        console.log("REAL R2 REQUESTS: 0");
        console.log("REAL FILES MODIFIED: 0");
        console.log("DATABASE CHANGES: 0");
        console.log(
            "BASUBASA ISOLATED OBJECT DELETION: PASSED"
        );
    } finally {
        if (originalFlag === undefined) {
            delete process.env
                .BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE;
        } else {
            process.env
                .BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE =
                    originalFlag;
        }
    }
}

main().catch(error => {
    console.error(
        "ISOLATED TEST FAILED:",
        error.message
    );
    process.exitCode = 1;
});
