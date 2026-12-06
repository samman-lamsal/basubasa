"use strict";

// The signed URL is a transferable storage capability. Only permit canonical
// object keys bound to the approved media row's identity and purpose.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function publicR2KeyBinding(media) {
    if (!media || typeof media.id !== "string" || !UUID.test(media.id) ||
        typeof media.object_key !== "string") return null;

    // UUID::text in PostgreSQL is lowercase; restrict the key to that form.
    const id = media.id.toLowerCase();
    const types = {
        post: {image: {mime: "image/webp", prefix: "posts/images/", suffix: ".webp", kind: "images"}},
        avatar: {image: {mime: "image/webp", prefix: "avatars/", suffix: ".webp", kind: "images"}},
        reel: {
            video: {mime: "video/mp4", prefix: "reels/videos/", suffix: ".mp4", kind: "reels"},
            image: {mime: "image/webp", prefix: "reels/thumbnails/", suffix: ".webp", kind: "reels"}
        }
    };
    const item = types[media.purpose]?.[media.media_type];
    if (!item || media.mime_type !== item.mime ||
        media.object_key !== `${item.prefix}${id}${item.suffix}`) return null;

    return Object.freeze({kind: item.kind, key: media.object_key});
}

module.exports = {publicR2KeyBinding};
