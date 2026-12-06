"use strict";
// RETIRED for registration (T-1, 2026-11-08): sign-up is protected by services/turnstile.js (requireTurnstile middleware,
// env BASUBASA_TURNSTILE_REQUIRED / BASUBASA_TURNSTILE_SECRET), with the frontend widget. This older path used other
// env names; running both would verify the same single-use token twice and refuse every sign-up. So the old flag now
// stops the server at startup with a clear message instead of silently double-verifying.
// verifySignupChallenge stays exported only for its existing unit test (testMode).
if (process.env.NODE_ENV !== "test" && process.env.BASUBASA_SIGNUP_TURNSTILE_ENABLED === "1") {
    throw new Error("BASUBASA_SIGNUP_TURNSTILE_ENABLED is retired. Use BASUBASA_TURNSTILE_REQUIRED=1 and BASUBASA_TURNSTILE_SECRET (T-1).");
}
function enabled() {
    return process.env.NODE_ENV !== "test" && process.env.BASUBASA_SIGNUP_TURNSTILE_ENABLED === "1";
}
async function verifySignupChallenge(req, injected = {}) {
    if (!enabled() && !injected.testMode) return true;
    const secret = process.env.BASUBASA_TURNSTILE_SECRET_KEY;
    const token = req.body?.turnstileToken;
    if (!secret || typeof token !== "string" || token.length < 8 || token.length > 2048) return false;
    const verify = injected.fetch || fetch;
    try {
        const response = await verify("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ secret, response: token, remoteip: req.ip || "" }),
            signal: AbortSignal.timeout(4500)
        });
        if (!response.ok) return false;
        const result = await response.json();
        return result?.success === true;
    } catch (_) { return false; }
}
module.exports = { enabled, verifySignupChallenge };
