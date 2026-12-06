const {logError}=require('../services/safeErrorLog');
const { signedRead } = require('../services/readCapability');
const jwt = require("jsonwebtoken");
const { ACCESS_TOKEN_ALGORITHM, bearerToken, validAccessClaims } = require("../services/accessTokenPolicy");
const pool = require("../db");
const { normalizeExpiredSuspension } = require("../services/suspension");
const ageEligibility = require("../services/ageEligibility");

// D33 (REVIEW ONLY): until an account's age is confirmed as 18+, it may reach only account, age-confirmation,
// session, privacy/data-rights and deletion endpoints. Everything else returns 403 AGE_CONFIRMATION_REQUIRED.
const AGE_GATE_ALLOWED = [
    /^\/api\/auth\/(me|logout|logout-all|change-password|request-deletion|deactivate-account)$/,
    /^\/api\/account-settings\/(age|sessions(\/[^/]+)?)$/,
    /^\/api\/privacy\/(data-requests(\/[^/]+(\/export)?)?|consents|moderation-decisions|legal\/contacts)$/
];

async function requireAuth(req, res, next) {
    req.user = null;
    const token = bearerToken(req.headers?.authorization);

    if (!token) {
        return res.status(401).json({
            success: false,
            error: "Authentication required"
        });
    }

    try {
        const payload = jwt.verify(
            token,
            process.env.JWT_ACCESS_SECRET,
            { algorithms: [ACCESS_TOKEN_ALGORITHM] }
        );
        if (!validAccessClaims(payload) || !require("../services/accessTokenPolicy").isUuid(payload.sessionId)) {
            return res.status(401).json({ success: false, error: "Invalid or revoked access token" });
        }

        const state = await signedRead(pool,{user:{id:payload.sub,sessionId:payload.sessionId,authVersion:payload.authVersion},operation:'account'});
        const result=state.outcome==='ok'?{rowCount:1,rows:[state.account]}:{rowCount:0,rows:[]};

        if (result.rowCount === 0) {
            return res.status(401).json({
                success: false,
                error: "Invalid or revoked access token"
            });
        }

        let account = result.rows[0];

        if (
            typeof payload.authVersion !== "number" ||
            payload.authVersion !== account.auth_version
        ) {
            return res.status(401).json({
                success: false,
                error: "Invalid or revoked access token"
            });
        }

        if (!["normal", "anonymous"].includes(account.account_type)) {
            return res.status(401).json({ success: false, error: "Invalid or revoked access token" });
        }

        account = await normalizeExpiredSuspension(
            pool,
            payload.sub,
            account,
            payload.sessionId
        );

        if (account.status === "suspended") {
            return res.status(403).json({
                success: false,
                error: "Account is suspended",
                suspendedUntil: account.suspended_until
            });
        }

        if (!["active", "restricted"].includes(account.status)) {
            return res.status(403).json({
                success: false,
                error: "Account is not active"
            });
        }

        if (!account.email_verified_at) {
            return res.status(403).json({
                success: false,
                error: "Email verification required",
                verificationRequired: true
            });
        }

        const ageRow = await pool.query(
            "SELECT date_of_birth::text AS dob FROM public.accounts WHERE id = $1", [payload.sub]);
        const ageStatus = ageEligibility.accountAgeStatus(ageRow.rows[0]?.dob ?? null, ageEligibility.utcToday());
        const path = String(req.originalUrl || "").split("?")[0];
        if (ageStatus !== "eligible" && !AGE_GATE_ALLOWED.some(rule => rule.test(path))) {
            return res.status(403).json(ageStatus === "unknown"
                ? { success: false, code: "AGE_CONFIRMATION_REQUIRED", error: "Please confirm your date of birth to continue." }
                : { success: false, code: "AGE_INELIGIBLE", error: "This account is not eligible for Basubasa." });
        }

        req.user = {
            ageStatus,
            id: payload.sub,
            accountType: account.account_type,
            // Internal-only trusted value from PostgreSQL after JWT/version checks.
            // Never sourced from request body, headers or unsigned claims.
            authVersion: account.auth_version,
            sessionId: payload.sessionId ?? null
        };

        next();

    } catch (error) {
        if (
            error.name === "JsonWebTokenError" ||
            error.name === "TokenExpiredError" ||
            error.name === "NotBeforeError"
        ) {
            return res.status(401).json({
                success: false,
                error: "Invalid or expired access token"
            });
        }

        logError('api.auth',"Authentication middleware error:", error);

        return res.status(500).json({
            success: false,
            error: "Authentication check failed"
        });
    }
}

module.exports = requireAuth;
