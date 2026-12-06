"use strict";
// Approval-time proof that the current private R2 bytes match the exact
// SHA-256 saved by the safety worker for the moderated image.
// A size/MIME/ETag HEAD is NOT a content digest and is not sufficient.
const crypto = require("node:crypto");
const {boundedR2ReviewRead} = require('./boundedR2ReviewRead');
const {MAX_SCANNABLE_IMAGE_BYTES} = require("./imageSafetyLimits");
const {reviewMediaStorageBinding} = require("./reviewMediaStorageBinding");
const SHA = /^[a-f0-9]{64}$/;
const ETAG = /^"[^"\x00-\x1f\x7f]+"$/;
function denied(code) {
    const error = new Error("Cloud image approval content binding unavailable");
    error.code = code;
    return error;
}
function compatible(meta, expectedLength, etag) {
    return meta && Number(meta.ContentLength) === expectedLength &&
        meta.ContentType === "image/webp" && meta.ETag === etag &&
        !meta.ContentRange;
}
async function verifyR2ImageReviewDigest({media, binding, expectedSha256, r2}) {
    if (!media || media.storage_provider !== "r2" ||
        media.media_type !== "image" || media.mime_type !== "image/webp" ||
        !binding || !["images", "reels"].includes(binding.kind) ||
        typeof binding.key !== "string" || binding.key !== media.object_key ||
        reviewMediaStorageBinding(media)?.kind !== binding.kind ||
        typeof expectedSha256 !== "string" || !SHA.test(expectedSha256) ||
        !Number.isSafeInteger(Number(media.size_bytes)) ||
        Number(media.size_bytes) < 1 ||
        Number(media.size_bytes) > MAX_SCANNABLE_IMAGE_BYTES ||
        !r2 || typeof r2.headObject !== "function" ||
        typeof r2.getObject !== "function") {
        throw denied("R2_IMAGE_DIGEST_MISMATCH");
    }
    const length = Number(media.size_bytes);
    let body;
    let etag;
    try {
        const first = await r2.headObject({kind: binding.kind, key: binding.key});
        etag = first?.ETag;
        if (typeof etag !== "string" || !ETAG.test(etag) ||
            !compatible(first, length, etag)) {
            throw denied("R2_IMAGE_DIGEST_MISMATCH");
        }
        const response = await r2.getObject({
            kind: binding.kind, key: binding.key, ifMatch: etag
        });
        if (!compatible(response, length, etag) ||
            !response.Body ||
            typeof response.Body[Symbol.asyncIterator] !== "function") {
            throw denied("R2_IMAGE_DIGEST_MISMATCH");
        }
        body = response.Body;
        const hash = crypto.createHash("sha256");
        let count = 0;
        for await (const chunk of body) {
            if (!Buffer.isBuffer(chunk) && !(chunk instanceof Uint8Array)) {
                throw denied("R2_IMAGE_DIGEST_MISMATCH");
            }
            count += chunk.byteLength;
            if (count > length || count > MAX_SCANNABLE_IMAGE_BYTES) {
                throw denied("R2_IMAGE_DIGEST_MISMATCH");
            }
            hash.update(chunk);
        }
        if (count !== length || hash.digest("hex") !== expectedSha256) {
            throw denied("R2_IMAGE_DIGEST_MISMATCH");
        }
        // Detect replacement during GET. Later replacements must also be
        // blocked at public delivery by object/version-bound authorization.
        const last = await r2.headObject({kind: binding.kind, key: binding.key});
        if (!compatible(last, length, etag)) {
            throw denied("R2_IMAGE_DIGEST_MISMATCH");
        }
        return true;
    } catch (error) {
        if (error?.code === "R2_IMAGE_DIGEST_MISMATCH") throw error;
        throw denied("R2_IMAGE_DIGEST_UNAVAILABLE");
    } finally {
        if (body && typeof body.destroy === "function" && !body.destroyed) {
            body.destroy();
        }
    }
}
module.exports = {verifyR2ImageReviewDigest: async function(input) {
    try { return await boundedR2ReviewRead(input?.r2, r2 => verifyR2ImageReviewDigest({...input, r2})); }
    catch (error) {
        if (error?.code === 'R2_IMAGE_DIGEST_MISMATCH') throw error;
        throw denied('R2_IMAGE_DIGEST_UNAVAILABLE');
    }
}};
