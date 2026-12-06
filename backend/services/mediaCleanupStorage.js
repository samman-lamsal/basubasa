"use strict";

const path = require("node:path");

const LOCAL_ROOT = "/var/www/basubasa-media";

const IMAGE_KEY =
    /^(posts\/images|avatars|reels\/thumbnails)\/[0-9a-f-]{36}\.webp$/i;

const VIDEO_KEY =
    /^reels\/videos\/[0-9a-f-]{36}\.mp4$/i;

function validateCleanupTarget(media) {
    if (!media || typeof media !== "object") {
        throw new Error("MissingMedia");
    }

    const provider = media.storage_provider;
    const key = media.object_key;
    const type = media.media_type;
    const mime = media.mime_type;

    if (!["local", "r2"].includes(provider)) {
        throw new Error("UnsupportedStorageProvider");
    }

    if (typeof key !== "string") {
        throw new Error("MissingObjectKey");
    }

    const image =
        type === "image" &&
        mime === "image/webp" &&
        IMAGE_KEY.test(key);

    const video =
        type === "video" &&
        mime === "video/mp4" &&
        VIDEO_KEY.test(key);

    if (!image && !video) {
        throw new Error("UnsafeStorageMetadata");
    }

    const size = Number(media.size_bytes);

    if (
        !Number.isSafeInteger(size) ||
        size <= 0
    ) {
        throw new Error("InvalidMediaSize");
    }

    const bucketKind = key.startsWith("reels/")
        ? "reels"
        : "images";

    let localPath = null;

    if (provider === "local") {
        localPath = path.resolve(LOCAL_ROOT, key);

        if (
            !localPath.startsWith(
                LOCAL_ROOT + path.sep
            )
        ) {
            throw new Error("UnsafeLocalPath");
        }
    }

    return {
        provider,
        bucketKind,
        key,
        sizeBytes: size,
        localPath
    };
}

module.exports = {
    validateCleanupTarget
};
