"use strict";
const {logError:logFailureSafely}=require('./safeErrorLog');


const fs = require("node:fs/promises");
const { constants } = require("node:fs");
const path = require("node:path");

const ROOT = "/var/www/basubasa-media";
const MAX_BYTES = 50_000_000;

async function sendLocalModeratorPreview(req, res, media) {
    let handle = null;

    try {
        const key = media.object_key;
        const mime = media.mime_type;

        const image =
            /^(posts\/images|avatars|reels\/thumbnails)\/[0-9a-f-]{36}\.webp$/i.test(key) &&
            mime === "image/webp";

        const video =
            /^reels\/videos\/[0-9a-f-]{36}\.mp4$/i.test(key) &&
            mime === "video/mp4";

        if (!image && !video) {
            return res.sendStatus(404);
        }

        const expected = Number(media.size_bytes);

        if (
            !Number.isSafeInteger(expected) ||
            expected < 12 ||
            expected > MAX_BYTES
        ) {
            return res.sendStatus(404);
        }

        const root = await fs.realpath(ROOT);
        const filename = path.resolve(ROOT, key);
        const resolved = await fs.realpath(filename);

        if (!resolved.startsWith(root + path.sep)) {
            return res.sendStatus(404);
        }

        handle = await fs.open(
            filename,
            constants.O_RDONLY | constants.O_NOFOLLOW
        );

        const stat = await handle.stat();

        if (!stat.isFile() || stat.size !== expected) {
            return res.sendStatus(404);
        }

        const signature = Buffer.alloc(12);
        const read = await handle.read(signature, 0, 12, 0);

        const valid = read.bytesRead === 12 && (
            image
                ? signature.toString("ascii", 0, 4) === "RIFF" &&
                  signature.toString("ascii", 8, 12) === "WEBP"
                : signature.toString("ascii", 4, 8) === "ftyp"
        );

        if (!valid) {
            return res.sendStatus(404);
        }

        let start = 0;
        let end = expected - 1;
        let status = 200;

        const range = req.headers?.range;

        if (range) {
            const match = /^bytes=(\d*)-(\d*)$/.exec(range);

            if (!match || (!match[1] && !match[2])) {
                res.set("Content-Range", `bytes */${expected}`);
                return res.sendStatus(416);
            }

            if (!match[1]) {
                const suffix = Number(match[2]);
                start = Math.max(0, expected - suffix);
            } else {
                start = Number(match[1]);
            }

            if (match[1] && match[2]) {
                end = Number(match[2]);
            }

            if (
                !Number.isSafeInteger(start) ||
                !Number.isSafeInteger(end) ||
                start >= expected ||
                start > end ||
                end < 0
            ) {
                res.set("Content-Range", `bytes */${expected}`);
                return res.sendStatus(416);
            }

            end = Math.min(end, expected - 1);
            status = 206;

            res.set(
                "Content-Range",
                `bytes ${start}-${end}/${expected}`
            );
        }

        res.status(status);
        res.set("Content-Type", mime);
        res.set("Content-Length", String(end - start + 1));
        res.set("Accept-Ranges", "bytes");
        res.set("Content-Disposition", "inline");
        res.set("Cache-Control", "private, no-store");
        res.set("X-Content-Type-Options", "nosniff");

        const stream = handle.createReadStream({
            start,
            end,
            autoClose: true
        });

        // The stream now owns the file handle.
        handle = null;

        stream.on("error", error => {
            logFailureSafely('api.service',
                "Moderator preview stream failed:",
                error.name
            );

            if (!res.headersSent) {
                res.status(503).end();
            } else {
                res.destroy();
            }
        });

        res.once("close", () => stream.destroy());
        stream.pipe(res);

    } finally {
        if (handle) {
            await handle.close();
        }
    }
}

module.exports = sendLocalModeratorPreview;
