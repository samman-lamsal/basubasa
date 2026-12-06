"use strict";

// Pure review/preflight contract. This module neither connects to a database nor
// activates the runtime gate. A report supplied by a caller is not DB proof.
const REQUIRED_CHECKS = Object.freeze([
    "columnsVerified", "writerInventoryComplete", "allWritersPersistModes",
    "postGuardVerified", "commentGuardVerified", "reelCommentGuardVerified",
    "reelCommentWritersPersistModes", "notificationGuardVerified",
    "aliasOwnershipContextVerified", "aliasDeletionVerified", "rolesVerified",
    "accountDeletionVerified", "historicalEvidenceReviewed",
    "historicalAvailabilityAccepted", "concurrentWritesCovered",
    "readersVerified", "integrationTestsPassed", "independentReviewApproved"
]);
const DIGEST_KEYS = Object.freeze(["sourceSHA256", "schemaSHA256", "classificationSHA256"]);
const ZERO_DIGEST = "0".repeat(64);

// Own-property access only: inherited/prototype values must never satisfy a check.
function own(obj, key) {
    return obj !== null && typeof obj === "object" && Object.prototype.hasOwnProperty.call(obj, key);
}
// A well-formed digest that is not the all-zero "file unreadable" placeholder.
function isRealDigest(value) {
    return typeof value === "string" && /^[0-9a-f]{64}$/.test(value) && value !== ZERO_DIGEST;
}

function transitionReadiness(evidence) {
    const checks = own(evidence, "checks") ? evidence.checks : null;
    const blockers = REQUIRED_CHECKS.filter(key => !(own(checks, key) && checks[key] === true));
    for (const key of DIGEST_KEYS) {
        if (!own(evidence, key) || !isRealDigest(evidence[key])) blockers.push(key);
    }
    if (!own(evidence, "version") || evidence.version !== "batch1-identity-v1") blockers.push("version");
    // Separate from mixed-mode audience policy; this report never authorizes it.
    return Object.freeze({ readyForCutoverReview: blockers.length === 0,
        mixedModeAllowed: false, blockers: Object.freeze(blockers) });
}
module.exports = { REQUIRED_CHECKS, transitionReadiness };
