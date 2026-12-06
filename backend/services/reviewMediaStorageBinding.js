"use strict";

const { publicR2KeyBinding } = require("./publicR2KeyBinding");

// Moderator decisions must never approve one media row using another
// object's bytes. This is intentionally narrower than generic storage-key
// syntax and keeps Story-video review private (not public signed delivery).
function reviewMediaStorageBinding(media) {
    if (!media || !["r2", "local"].includes(media.storage_provider)) {
        return null;
    }

    const publicBinding = publicR2KeyBinding(media);
    if (publicBinding) {
        return publicBinding;
    }

    // Reserved Story videos reuse the private reels video bucket/prefix.
    // This grants no public download and is never accepted for local media.
    if (media.storage_provider === "r2" &&
        media.purpose === "story" && media.media_type === "video" &&
        media.mime_type === "video/mp4" &&
        typeof media.id === "string" &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(media.id) &&
        media.object_key === `reels/videos/${media.id.toLowerCase()}.mp4`) {
        return Object.freeze({kind: "reels", key: media.object_key});
    }

    return null;
}

module.exports = { reviewMediaStorageBinding };
