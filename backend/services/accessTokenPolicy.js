"use strict";

// Matches the existing login/refresh signer's HS256 default explicitly.
// No new issuer/audience policy or legacy-session cutoff is invented here.
const ACCESS_TOKEN_ALGORITHM = "HS256";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function isUuid(value) {
    return typeof value === "string" && value.length === 36 && UUID.test(value);
}
function bearerToken(header) {
    if (typeof header !== "string") return null;
    const match = /^Bearer ([^\s]+)$/.exec(header);
    return match && match[0] === header ? match[1] : null;
}
function validAccessClaims(payload) {
    return payload !== null && typeof payload === "object" && !Array.isArray(payload) &&
        isUuid(payload.sub) && Number.isSafeInteger(payload.authVersion) && payload.authVersion >= 0 &&
        Number.isSafeInteger(payload.exp) && payload.exp > 0 &&
        (payload.sessionId === undefined || isUuid(payload.sessionId));
}
module.exports = { ACCESS_TOKEN_ALGORITHM, isUuid, bearerToken, validAccessClaims };
