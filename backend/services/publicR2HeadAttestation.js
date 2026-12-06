"use strict";

// A public signed URL is transferable. Refuse to issue one if R2 currently
// reports an object whose size or MIME differs from the approved DB row.
// This is metadata attestation, NOT a content-SHA proof or a revocation fence.
const {MAX_SCANNABLE_IMAGE_BYTES} = require("./imageSafetyLimits");
const MAX_PUBLIC_IMAGE_BYTES = MAX_SCANNABLE_IMAGE_BYTES;
const MAX_PUBLIC_VIDEO_BYTES = 50_000_000;

function publicR2HeadAttestation(media, binding, head) {
    if (!media || !binding || !head || typeof head !== "object") return false;
    if (binding.key !== media.object_key ||
        !["images", "reels"].includes(binding.kind)) return false;
    const maxBytes = media.mime_type === "video/mp4"
        ? MAX_PUBLIC_VIDEO_BYTES : media.mime_type === "image/webp"
            ? MAX_PUBLIC_IMAGE_BYTES : 0;
    if (maxBytes === 0) return false;
    const declared = Number(media.size_bytes);
    const remote = Number(head.ContentLength);
    if (!Number.isSafeInteger(declared) || declared <= 0 || declared > maxBytes ||
        !Number.isSafeInteger(remote) || remote !== declared ||
        head.ContentType !== media.mime_type) return false;
    // A missing or malformed entity tag is an unverifiable object identity.
    if (typeof head.ETag !== "string" || head.ETag.length < 3 ||
        head.ETag.length > 256 || /[\x00-\x1f\x7f]/.test(head.ETag) ||
        !/^"[^"\r\n]+"$/.test(head.ETag)) return false;
    return true;
}
module.exports = {publicR2HeadAttestation};
