"use strict";

const fs = require("node:fs/promises");
const constants = require("node:fs").constants;
const path = require("node:path");
const crypto = require("node:crypto");
const {MAX_SCANNABLE_IMAGE_BYTES} = require('./imageSafetyLimits');
const { reviewMediaStorageBinding } = require("./reviewMediaStorageBinding");

const ROOT = "/var/www/basubasa-media";

async function verifyLocalMedia(media, expectedSha256) {
    if (typeof expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(expectedSha256)) {
        throw new Error('LocalScanDigestRequired');
    }
    const binding = reviewMediaStorageBinding(media);
    if (!binding) {
        throw new Error("InvalidLocalMetadata");
    }
    const key = binding.key;
    const mime = media.mime_type;

    const image =
        /^(posts\/images|avatars|reels\/thumbnails)\/[0-9a-f-]{36}\.webp$/i
            .test(key) &&
        mime === "image/webp";

    const video =
        /^reels\/videos\/[0-9a-f-]{36}\.mp4$/i.test(key) &&
        mime === "video/mp4";

    if (!image && !video) {
        throw new Error("InvalidLocalMetadata");
    }
    const length = Number(media.size_bytes);
    if (!Number.isSafeInteger(length) || length < 12 ||
        length > (image ? MAX_SCANNABLE_IMAGE_BYTES : 50_000_000)) {
        throw new Error('LocalSizeMismatch');
    }

    const root = await fs.realpath(ROOT);
    const filename = path.resolve(ROOT, key);
    const resolved = await fs.realpath(filename);

    if (!resolved.startsWith(root + path.sep)) {
        throw new Error("UnsafeLocalPath");
    }

    const file = await fs.open(
        filename,
        constants.O_RDONLY | constants.O_NOFOLLOW
    );

    try {
        const stat = await file.stat();

        if (
            !stat.isFile() ||
            !Number.isSafeInteger(Number(media.size_bytes)) ||
            Number(media.size_bytes) < 12 ||
            stat.size !== Number(media.size_bytes)
        ) {
            throw new Error("LocalSizeMismatch");
        }

        const signature = Buffer.alloc(12);
        const read = await file.read(
            signature, 0, 12, 0
        );

        if (read.bytesRead !== 12) {
            throw new Error("LocalFileTooShort");
        }

        const valid = image
            ? signature.toString("ascii", 0, 4) === "RIFF" &&
              signature.toString("ascii", 8, 12) === "WEBP"
            : signature.toString("ascii", 4, 8) === "ftyp";

        if (!valid) {
            throw new Error("LocalSignatureMismatch");
        }

        // Hash the same descriptor that passed signature checks, with bounded
        // memory. Size/signature alone do not bind a file to its safety scan.
        const hash = crypto.createHash('sha256').update(signature);
        const buffer = Buffer.alloc(Math.min(65536, length));
        let position = 12;
        try {
            while (position < length) {
                const next = await file.read(buffer, 0, Math.min(buffer.length, length-position), position);
                if (!Number.isInteger(next.bytesRead) || next.bytesRead < 1 ||
                    next.bytesRead > Math.min(buffer.length, length-position)) {
                    throw new Error('LocalFileChanged');
                }
                hash.update(buffer.subarray(0,next.bytesRead));
                position += next.bytesRead;
            }
            const after = await file.stat();
            if (!after.isFile() || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs ||
                after.ctimeMs !== stat.ctimeMs || after.ino !== stat.ino || after.dev !== stat.dev ||
                hash.digest('hex') !== expectedSha256) {
                throw new Error('LocalScanDigestMismatch');
            }
        } finally {
            buffer.fill(0);
            signature.fill(0);
        }

        return true;

    } finally {
        await file.close();
    }
}

module.exports = verifyLocalMedia;
