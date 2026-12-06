"use strict";

const BASE = (
    process.env.PUBLIC_BASE_URL ||
    "https://basubasa.com"
).replace(/\/+$/, "");

const UUID =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function mediaPublicUrl(media) {
    if (!media) return null;

    if (media.storage_provider === "r2") {
        if (!UUID.test(media.id)) {
            throw new Error("Invalid cloud media ID");
        }

        return `${BASE}/api/media/public/${media.id}`;
    }

    if (media.storage_provider === "local") {
        const key = media.object_key;

        const id = typeof media.id === "string"
            ? media.id.toLowerCase()
            : "";
        const match = typeof key === "string"
            ? /^(posts\/images|avatars|reels\/videos|reels\/thumbnails)\/([0-9a-f-]{36})\.(webp|mp4)$/.exec(key)
            : null;
        const prefix = match?.[1];
        const extension = prefix === "reels/videos" ? "mp4" : "webp";
        if (
            !UUID.test(id) || !match ||
            match[2] !== id || match[3] !== extension ||
            key !== `${prefix}/${id}.${extension}`
        ) {
            throw new Error("Invalid local media key");
        }

        return `${BASE}/media/${key}`;
    }

    throw new Error("Unsupported media storage provider");
}

module.exports = mediaPublicUrl;
