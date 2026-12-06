"use strict";
// A video can be approved only when the current private R2 object is exactly
// the MP4 whose sampled frames were sent for moderation. This does not pin
// future object versions or authorize public delivery.
const crypto = require("node:crypto");
const {boundedR2ReviewRead} = require('./boundedR2ReviewRead');
const {reviewMediaStorageBinding} = require("./reviewMediaStorageBinding");
const SHA256 = /^[a-f0-9]{64}$/;
const ETAG = /^"[^"\x00-\x1f\x7f]+"$/;
const MAX_VIDEO_BYTES = 50_000_000;
function refuse(code = "R2_VIDEO_DIGEST_MISMATCH") {
    const error = new Error("Video review content mismatch");
    error.code = code;
    return error;
}
function matches(metadata, length, etag) {
    return metadata && Number(metadata.ContentLength) === length &&
        metadata.ContentType === "video/mp4" && metadata.ETag === etag &&
        !metadata.ContentRange;
}
async function verifyR2VideoReviewDigest({media, binding, expectedSha256, r2} = {}) {
    const canonical = media && reviewMediaStorageBinding(media);
    if (!media || media.status !== "ready" || media.deleted_at !== null ||
        media.storage_provider !== "r2" || media.media_type !== "video" ||
        media.mime_type !== "video/mp4" || !canonical ||
        canonical.kind !== "reels" || !binding ||
        binding.kind !== "reels" || binding.key !== media.object_key ||
        canonical.key !== media.object_key || !SHA256.test(expectedSha256 || "") ||
        !Number.isSafeInteger(Number(media.size_bytes)) ||
        Number(media.size_bytes) < 16 || Number(media.size_bytes) > MAX_VIDEO_BYTES ||
        !r2 || typeof r2.headObject !== "function" ||
        typeof r2.getObject !== "function") {
        throw refuse();
    }
    const length = Number(media.size_bytes);
    let body;
    try {
        const head = await r2.headObject({kind: "reels", key: binding.key});
        const etag = head?.ETag;
        if (typeof etag !== "string" || !ETAG.test(etag) || !matches(head, length, etag)) {
            throw refuse();
        }
        const response = await r2.getObject({kind: "reels", key: binding.key, ifMatch: etag});
        if (!matches(response, length, etag) ||
            !response.Body || typeof response.Body[Symbol.asyncIterator] !== "function") {
            throw refuse();
        }
        body = response.Body;
        const sha = crypto.createHash("sha256");
        let count = 0;
        for await (const chunk of body) {
            if (!Buffer.isBuffer(chunk) && !(chunk instanceof Uint8Array)) throw refuse();
            count += chunk.byteLength;
            if (count > length || count > MAX_VIDEO_BYTES) throw refuse();
            sha.update(chunk);
        }
        if (count !== length || sha.digest("hex") !== expectedSha256) throw refuse();
        // This detects a concurrent replacement, not a future replacement.
        const after = await r2.headObject({kind: "reels", key: binding.key});
        if (!matches(after, length, etag)) throw refuse();
        return true;
    } catch (error) {
        if (error?.code === "R2_VIDEO_DIGEST_MISMATCH") throw error;
        throw refuse("R2_VIDEO_DIGEST_UNAVAILABLE");
    } finally {
        if (body && typeof body.destroy === "function" && !body.destroyed) body.destroy();
    }
}
module.exports = {verifyR2VideoReviewDigest: async function(input) {
    try { return await boundedR2ReviewRead(input?.r2, r2 => verifyR2VideoReviewDigest({...input, r2})); }
    catch (error) {
        if (error?.code === 'R2_VIDEO_DIGEST_MISMATCH') throw error;
        throw refuse('R2_VIDEO_DIGEST_UNAVAILABLE');
    }
}};
