"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const r2Storage = require("../backend/services/r2Storage");

test("signed read URLs longer than the scanner's 60-second window fail before config access", async () => {
    const key = "reels/videos/123e4567-e89b-42d3-a456-426614174000.mp4";

    for (const expiresIn of [61, 300]) {
        await assert.rejects(
            r2Storage.createSignedReadUrl({ kind: "reels", key, expiresIn }),
            error => error.message === "Invalid signed URL expiry"
        );
    }
});
