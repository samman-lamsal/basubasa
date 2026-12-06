"use strict";

// The R2 HEAD may take long enough for moderation/audience eligibility to
// change. Require another independent, same-viewer DB check immediately before
// creating a transferable signed URL. This narrows (but cannot eliminate) the
// authorization-to-sign race or revoke previously issued URLs.
const {publicR2KeyBinding} = require("./publicR2KeyBinding");
const FIELDS = Object.freeze([
    "id", "object_key", "size_bytes", "mime_type", "purpose",
    "media_type", "owner_is_private"
]);

function publicR2FinalEligibility(approved, current, expectedBinding) {
    if (!approved || !current || !expectedBinding ||
        typeof approved !== "object" || typeof current !== "object" ||
        typeof expectedBinding !== "object") return false;

    for (const field of FIELDS) {
        if (!Object.prototype.hasOwnProperty.call(approved, field) ||
            !Object.prototype.hasOwnProperty.call(current, field) ||
            approved[field] !== current[field]) return false;
    }
    // For images, a moderation job reset or digest change during the
    // remote read must revoke delivery before the buffered bytes are served.
    if (approved.mime_type === "image/webp") {
        const sha = approved.image_scan_sha256;
        if (typeof sha !== "string" || !/^[a-f0-9]{64}$/.test(sha) ||
            current.image_scan_sha256 !== sha) return false;
    }
    if (approved.mime_type === "video/mp4") {
        const sha = approved.video_scan_sha256;
        if (typeof sha !== "string" || !/^[a-f0-9]{64}$/.test(sha) ||
            current.video_scan_sha256 !== sha) return false;
    }
    const binding = publicR2KeyBinding(current);
    return Boolean(binding && binding.kind === expectedBinding.kind &&
        binding.key === expectedBinding.key);
}

module.exports = {publicR2FinalEligibility};
