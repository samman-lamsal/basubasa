"use strict";

// Pure, side-effect-free policy. Never import production database or credentials here.
const ROOT = "/home/samman/basubasa-staging/source";
const VALID_MODES = Object.freeze(["--status", "--once", "--loop"]);
const LOCK_KEYS = Object.freeze([414149, 420001]);

function validateMode(args) {
    if (!Array.isArray(args) || args.length !== 1 || !VALID_MODES.includes(args[0])) {
        throw new Error("Usage: node scripts/basubasaOpsSupervisor.js --status|--once|--loop");
    }
    return args[0];
}

function verifyStaging({env, realRoot, mode}) {
    if (realRoot !== ROOT || env.NODE_ENV !== "test" ||
        env.DB_NAME !== "socialapp_test" || env.DB_HOST !== "/var/run/postgresql") {
        throw new Error("STAGING_ENVIRONMENT_REQUIRED");
    }
    if (mode === "--status") return;
    if (env.BASUBASA_OPS_STAGING_MEDIA_WORKER_ENABLED !== "1" ||
        env.BASUBASA_OPS_ALLOW_PAID_MODERATION !== "1" ||
        env.BASUBASA_REQUIRE_INDEPENDENT_MEDIA_REVIEW !== "1" ||
        env.BASUBASA_REEL_AUDIO_DELIVERY_HOLD_ENABLED !== "1") {
        throw new Error("STAGING_WORKER_REQUIRED_GATES_MISSING");
    }
    if (env.BASUBASA_REEL_AUDIO_STAGE4B_PUBLISH_ENABLED === "1" ||
        env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE === "1") {
        throw new Error("PUBLISH_OR_PHYSICAL_DELETE_MUST_REMAIN_DISABLED");
    }
}

function verifySourcePool(options) {
    if (!options || options.database !== "socialapp_test" ||
        options.host !== "/var/run/postgresql") {
        throw new Error("SOURCE_WORKER_POOL_IS_NOT_LOCAL_TEST_DATABASE");
    }
}

function chooseKind({image = 0, video = 0}, previousKind = null) {
    const images = Number(image), videos = Number(video);
    if (![images, videos].every(n => Number.isSafeInteger(n) && n >= 0)) {
        throw new Error("INVALID_QUEUE_COUNT");
    }
    if (images && videos) return previousKind === "video" ? "image" : "video";
    if (videos) return "video";
    if (images) return "image";
    return null;
}

function verifyPollSeconds(value) {
    const n = Number(value === undefined ? "60" : value);
    if (!Number.isInteger(n) || n < 30 || n > 600) throw new Error("INVALID_POLL_SECONDS");
    return n;
}

module.exports = {ROOT, VALID_MODES, LOCK_KEYS, validateMode, verifyStaging,
    verifySourcePool, chooseKind, verifyPollSeconds};
