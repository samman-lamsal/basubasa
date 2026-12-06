"use strict";

const crypto = require("node:crypto");

const UUID =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function shouldUseR2(accountId, accountType) {
    if (process.env.BASUBASA_R2_FIRST !== "1") {
        return false;
    }

    if (
        typeof accountId !== "string" ||
        !UUID.test(accountId)
    ) {
        return false;
    }

    const id = accountId.toLowerCase();

    const pilots = new Set(
        (process.env.BASUBASA_R2_PILOT_ACCOUNT_IDS || "")
            .split(/[\s,]+/)
            .map(value => value.toLowerCase())
            .filter(Boolean)
    );

    // Existing pilots stay on R2 at every percentage.
    if (pilots.has(id)) {
        return true;
    }

    // Do not automatically enroll anonymous accounts.
    if (accountType !== "normal") {
        return false;
    }

    const raw =
        process.env.BASUBASA_R2_ROLLOUT_PERCENT || "0";

    if (!/^(100|[1-9]?[0-9])$/.test(raw)) {
        return false;
    }

    const percent = Number(raw);

    if (percent === 0) {
        return false;
    }

    // Stable across deployments and process restarts.
    // Higher percentages include earlier cohorts.
    const slot = crypto
        .createHash("sha256")
        .update("basubasa-r2-cohort-v1:" + id)
        .digest()
        .readUInt32BE(0) % 10000;

    return slot < percent * 100;
}

module.exports = { shouldUseR2 };
