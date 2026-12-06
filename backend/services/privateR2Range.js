"use strict";

const VIDEO_CHUNK_BYTES = 1024 * 1024;
class InvalidMediaRange extends Error {
    constructor() { super("Unsatisfiable media byte range"); this.name = "InvalidMediaRange"; }
}

// All private-video requests are capped at 1 MiB so authorization is rechecked
// for each subsequent chunk. Image requests may return the complete approved
// image (up to the media endpoint's existing 10 MB object-size limit).
function planPrivateRange({ mimeType, size, rangeHeader }) {
    if (!Number.isSafeInteger(size) || size < 1 ||
        !["image/webp", "video/mp4"].includes(mimeType)) {
        throw new TypeError("Invalid approved media metadata");
    }

    let start = 0;
    let end = size - 1;
    let partial = false;

    if (rangeHeader !== undefined) {
        const range = typeof rangeHeader === "string"
            ? /^bytes=(\d*)-(\d*)$/.exec(rangeHeader) : null;
        if (!range || (!range[1] && !range[2])) throw new InvalidMediaRange();
        if (!range[1]) {
            const suffix = Number(range[2]);
            if (!Number.isSafeInteger(suffix) || suffix < 1) throw new InvalidMediaRange();
            start = Math.max(0, size - suffix);
        } else {
            start = Number(range[1]);
            end = range[2] ? Number(range[2]) : size - 1;
            if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
                start >= size || end < start) throw new InvalidMediaRange();
            end = Math.min(end, size - 1);
        }
        partial = true;
    }

    if (mimeType === "video/mp4") {
        if (end - start + 1 > VIDEO_CHUNK_BYTES) {
            end = start + VIDEO_CHUNK_BYTES - 1;
        }
        partial = true;
    }

    return { start, end, partial, length: end - start + 1,
        contentRange: partial ? `bytes ${start}-${end}/${size}` : null };
}

module.exports = { planPrivateRange, InvalidMediaRange };
