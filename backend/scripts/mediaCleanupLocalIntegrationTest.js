"use strict";

require("dotenv").config({ quiet: true });

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const sharp = require("sharp");

const { removeStoredObject } =
    require("../services/mediaCleanupObjectRemover");

const ROOT = "/var/www/basubasa-media/posts/images";

async function main() {
    console.log("=== LOCAL DELETION INTEGRATION TEST ===");

    assert.notEqual(
        process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE,
        "1",
        "Production physical deletion switch is enabled"
    );

    assert.notEqual(
        process.env.BASUBASA_MEDIA_CLEANUP_LOCAL_DELETE,
        "1",
        "Production local deletion switch is enabled"
    );

    assert.equal(await fs.realpath(ROOT), ROOT);

    const id = crypto.randomUUID();
    const key = `posts/images/${id}.webp`;
    const file = path.join(ROOT, `${id}.webp`);

    const protectedId = crypto.randomUUID();
    const protectedFile =
        path.join(ROOT, `${protectedId}.webp`);

    const linkId = crypto.randomUUID();
    const linkFile = path.join(ROOT, `${linkId}.webp`);

    const originalPhysical =
        process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE;

    const originalLocal =
        process.env.BASUBASA_MEDIA_CLEANUP_LOCAL_DELETE;

    let fileCreated = false;
    let protectedCreated = false;
    let linkCreated = false;

    try {
        const image = await sharp({
            create: {
                width: 32,
                height: 32,
                channels: 3,
                background: {
                    r: 20,
                    g: 150,
                    b: 90
                }
            }
        }).webp().toBuffer();

        await fs.writeFile(file, image, {
            flag: "wx",
            mode: 0o600
        });

        fileCreated = true;

        const media = {
            storage_provider: "local",
            object_key: key,
            media_type: "image",
            mime_type: "image/webp",
            size_bytes: image.length
        };

        process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE =
            "1";

        delete process.env.BASUBASA_MEDIA_CLEANUP_LOCAL_DELETE;

        await assert.rejects(
            removeStoredObject(media),
            /LocalDeletionDisabled/
        );

        console.log("LOCAL KILL SWITCH: PASSED");

        process.env.BASUBASA_MEDIA_CLEANUP_LOCAL_DELETE =
            "1";

        await assert.rejects(
            removeStoredObject({
                ...media,
                size_bytes: image.length + 1
            }),
            /UnsafeLocalFile/
        );

        await fs.access(file);

        console.log("FILE SIZE PROTECTION: PASSED");

        const removed = await removeStoredObject(media);

        assert.equal(removed, "REMOVED");

        await assert.rejects(
            fs.access(file),
            error => error.code === "ENOENT"
        );

        console.log("ISOLATED LOCAL FILE REMOVAL: PASSED");

        const repeated = await removeStoredObject(media);

        assert.equal(repeated, "ALREADY_ABSENT");

        console.log("REPEATED DELETION: PASSED");

        // Create a separate temporary file and symlink.
        // The target must remain untouched.
        await fs.writeFile(protectedFile, image, {
            flag: "wx",
            mode: 0o600
        });
        protectedCreated = true;

        await fs.symlink(protectedFile, linkFile);
        linkCreated = true;

        await assert.rejects(
            removeStoredObject({
                ...media,
                object_key:
                    `posts/images/${linkId}.webp`
            }),
            /UnsafeLocalFile/
        );

        await fs.access(protectedFile);

        console.log("SYMLINK PROTECTION: PASSED");

        console.log("REAL USER MEDIA DELETED: 0");
        console.log("CLOUDFLARE R2 OPERATIONS: 0");
        console.log("DATABASE CHANGES: 0");

        console.log(
            "BASUBASA LOCAL DELETION INTEGRATION: PASSED"
        );

    } finally {
        if (linkCreated) {
            await fs.unlink(linkFile).catch(() => {});
        }

        if (protectedCreated) {
            await fs.unlink(protectedFile).catch(() => {});
        }

        if (fileCreated) {
            await fs.unlink(file).catch(() => {});
        }

        if (originalPhysical === undefined) {
            delete process.env
                .BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE;
        } else {
            process.env
                .BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE =
                    originalPhysical;
        }

        if (originalLocal === undefined) {
            delete process.env
                .BASUBASA_MEDIA_CLEANUP_LOCAL_DELETE;
        } else {
            process.env
                .BASUBASA_MEDIA_CLEANUP_LOCAL_DELETE =
                    originalLocal;
        }
    }
}

main().catch(error => {
    console.error(
        "LOCAL INTEGRATION TEST FAILED:",
        error.message
    );
    process.exitCode = 1;
});
