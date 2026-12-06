"use strict";

function isSelfReviewForbidden(reviewerId, ownerId) {
    if (
        process.env.BASUBASA_REQUIRE_INDEPENDENT_MEDIA_REVIEW
        !== "1"
    ) {
        return false;
    }

    // Fail closed when independent review is enabled.
    if (
        typeof reviewerId !== "string" ||
        typeof ownerId !== "string"
    ) {
        return true;
    }

    return reviewerId.toLowerCase() ===
           ownerId.toLowerCase();
}

module.exports = isSelfReviewForbidden;
