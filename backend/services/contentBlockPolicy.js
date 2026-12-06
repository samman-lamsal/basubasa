"use strict";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Content references are never account-block references, including on DELETE.
// Do not resolve the owner, inspect account block state, or mutate follows here.
function classifyBlockRequest(body) {
    if (!body || typeof body !== "object" || Array.isArray(body)) return { kind: "invalid" };
    const keys = Object.keys(body);
    if (keys.length !== 1 || !["accountId", "postId", "commentId"].includes(keys[0])) return { kind: "invalid" };
    const key = keys[0];
    if (typeof body[key] !== "string" || body[key].length !== 36 || !UUID.test(body[key])) return { kind: "invalid" };
    return { kind: key === "accountId" ? "profile" : "content", reference: key, id: body[key] };
}

function requireProfileBlockRequest(req, res, next) {
    res.set("Cache-Control", "private, no-store, max-age=0");
    res.vary("Authorization");
    const request = classifyBlockRequest(req.body);
    if (request.kind === "invalid") {
        return res.status(400).json({ success: false, error: "Provide exactly one valid accountId, postId, or commentId" });
    }
    if (request.kind === "content") {
        // Uniform for self/other, normal/anonymous, missing/existing, blocked/
        // unblocked, and POST/DELETE. No query and no account relationship effect.
        // No success is claimed without durable context storage/read enforcement.
        return res.status(503).json({ success: false, error: "Content-scoped blocking is unavailable" });
    }
    return next();
}

module.exports = { classifyBlockRequest, requireProfileBlockRequest };
