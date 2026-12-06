"use strict";
const {logError:logFailureSafely}=require('../services/safeErrorLog');


const express = require("express");


const optionalAuth = require("../middleware/optionalAuth");

const router = express.Router();

const STRICT_LOCAL_MEDIA_DELIVERY =
    process.env.BASUBASA_REQUIRE_LOCAL_MEDIA_APPROVAL === "1";


const MEDIA_PATH =
    /^\/media\/(posts\/images|avatars|reels\/videos|reels\/thumbnails)\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.(webp|mp4)$/i;

router.get("/local-authorize", optionalAuth, async (req, res) => {
    res.set({
        "Cache-Control": "private, no-store, max-age=0, must-revalidate",
        "CDN-Cache-Control": "no-store",
        "Surrogate-Control": "no-store",
        "Pragma": "no-cache",
        "Vary": "Authorization"
    });

    const originalURI =
        req.get("X-Basubasa-Original-URI") || "";

    if (originalURI.length > 512) {
        return res.sendStatus(403);
    }

    const pathname = originalURI.split("?")[0];
    const match = MEDIA_PATH.exec(pathname);

    if (!match) {
        return res.sendStatus(403);
    }

    const category = match[1].toLowerCase();
    const extension = match[3].toLowerCase();

    if (
        (category === "reels/videos" && extension !== "mp4") ||
        (category !== "reels/videos" && extension !== "webp")
    ) {
        return res.sendStatus(403);
    }

    const key = pathname.slice("/media/".length);

    try {
        if (process.env.BASUBASA_REQUIRE_LOCAL_MEDIA_APPROVAL !== "1") return res.sendStatus(403);
        const media = await require('../services/publicMediaAccess').findAuthorizedMedia(match[2],req.user?.id || null,'local');
        // This is ONLY an auth_request decision. The reverse proxy must route
        // every file request here, disable caching and prevent direct aliases.
        // It cannot attest the bytes read later by nginx or recall cached bytes.
        return media && media.object_key === key
            ? res.status(204).end() : res.sendStatus(403);

    } catch (error) {
        logFailureSafely('api.route',
            "Local media authorization error:",
            error.name
        );

        // Database errors must never allow file delivery.
        return res.sendStatus(503);
    }
});

module.exports = router;
