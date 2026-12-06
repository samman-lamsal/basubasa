"use strict";

const LIFETIME_HOURS = Object.freeze({ "24h": 24, "7d": 168, "30d": 720, forever: null });

function resolvePostOptions(body, accountType) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new Error("Invalid post request");
    }
    const mode = body.postingMode === undefined ? accountType : body.postingMode;
    if (mode !== "normal" && mode !== "anonymous") throw new Error("Invalid posting mode");
    if (accountType !== "normal" && accountType !== "anonymous") throw new Error("Invalid account type");
    if (mode === "normal" && accountType !== "normal") throw new Error("Normal profile required");
    const lifetime = body.lifetime === undefined ? "forever" : body.lifetime;
    if (typeof lifetime !== "string" || !Object.hasOwn(LIFETIME_HOURS, lifetime)) {
        throw new Error("Invalid post lifetime");
    }
    return { mode, lifetime, lifetimeHours: LIFETIME_HOURS[lifetime] };
}

module.exports = { resolvePostOptions };
