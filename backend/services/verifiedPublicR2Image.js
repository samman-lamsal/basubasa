"use strict";

// Public image delivery is a bounded, server-mediated digest-verified GET.
// A transferable presigned URL cannot bind the bytes to an approved safety
// digest, and R2 metadata/ETag alone are not a content attestation.
const crypto = require("node:crypto");
const {MAX_SCANNABLE_IMAGE_BYTES} = require("./imageSafetyLimits");
const {publicR2HeadAttestation} = require("./publicR2HeadAttestation");
const {publicR2KeyBinding} = require("./publicR2KeyBinding");
const {boundedR2ReviewRead} = require("./boundedR2ReviewRead");

const SHA256 = /^[a-f0-9]{64}$/;
function unavailable() {
    const error = new Error("Approved public image bytes unavailable");
    error.code = "PUBLIC_IMAGE_BYTES_UNAVAILABLE";
    return error;
}

async function getVerifiedPublicImage(input) {
    if (!input?.r2 || typeof input.r2.getObject !== "function") throw unavailable();
    try {
        // Storage-only callback: late work must never write to the database or
        // publish bytes. The caller still rechecks eligibility after success.
        return await boundedR2ReviewRead({
            headObject: args => input.r2.headObject(args),
            getObject: args => input.r2.getObject(args)
        }, r2 => readVerifiedPublicImage({...input, r2}));
    } catch {
        throw unavailable();
    }
}

async function readVerifiedPublicImage({media, binding, head, r2}) {
    if (!media || media.media_type !== "image" ||
        media.mime_type !== "image/webp" ||
        !binding || !["images", "reels"].includes(binding.kind) ||
        binding.key !== media.object_key ||
        publicR2KeyBinding(media)?.kind !== binding.kind ||
        !publicR2HeadAttestation(media, binding, head) ||
        !SHA256.test(media.image_scan_sha256 || "") ||
        !r2 || typeof r2.getObject !== "function") {
        throw unavailable();
    }
    const length = Number(media.size_bytes);
    if (!Number.isSafeInteger(length) || length < 1 ||
        length > MAX_SCANNABLE_IMAGE_BYTES) throw unavailable();

    let stream;
    try {
        // Conditional GET pins this read to the observed object ETag.
        // Independently verify SHA-256 rather than treating ETag as a hash.
        const response = await r2.getObject({
            kind: binding.kind,
            key: binding.key,
            ifMatch: head.ETag
        });
        // Retain the body before validating metadata so rejected responses
        // release their storage connection without consuming untrusted bytes.
        stream = response?.Body;
        if (!response || response.ETag !== head.ETag ||
            response.ContentType !== "image/webp" ||
            Number(response.ContentLength) !== length ||
            response.ContentRange != null ||
            !response.Body ||
            typeof response.Body[Symbol.asyncIterator] !== "function") {
            throw unavailable();
        }
        const hash = crypto.createHash("sha256");
        const pieces = [];
        let count = 0;
        for await (const chunk of stream) {
            if (!Buffer.isBuffer(chunk) && !(chunk instanceof Uint8Array)) {
                throw unavailable();
            }
            count += chunk.byteLength;
            if (count > length || count > MAX_SCANNABLE_IMAGE_BYTES) {
                throw unavailable();
            }
            const copy = Buffer.from(chunk);
            hash.update(copy);
            pieces.push(copy);
        }
        if (count !== length ||
            hash.digest("hex") !== media.image_scan_sha256) {
            throw unavailable();
        }
        // The caller must recheck database eligibility AFTER this read.
        // Never hand this buffer to public output before that recheck.
        return Buffer.concat(pieces, length);
    } catch (error) {
        if (error?.code === "PUBLIC_IMAGE_BYTES_UNAVAILABLE") throw error;
        throw unavailable();
    } finally {
        try {
            if (stream && typeof stream.destroy === "function" &&
                !stream.destroyed) stream.destroy();
        } catch {
            // Adapter cleanup failures must not expose storage diagnostics.
            throw unavailable();
        }
    }
}
module.exports = {getVerifiedPublicImage};
