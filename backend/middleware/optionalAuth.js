
const {logError:logFailureSafely}=require('../services/safeErrorLog');
const { signedRead } = require('../services/readCapability');
const jwt = require("jsonwebtoken");
const { ACCESS_TOKEN_ALGORITHM, bearerToken, validAccessClaims } = require("../services/accessTokenPolicy");
const pool = require("../db");
const { normalizeExpiredSuspension } = require("../services/suspension");

async function optionalAuth(req, res, next) {
    req.user = null;
    const authHeader = req.headers?.authorization;

    // No token = continue as a public visitor.
    if (authHeader == null) {
        req.user = null;
        return next();
    }

    const token = bearerToken(authHeader);
    if (!token) {
        return res.status(401).json({
            success: false,
            error: "Invalid authorization header"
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

        req.user = {
            id: payload.sub,
            accountType: account.account_type,
            sessionId: payload.sessionId,
            authVersion: account.auth_version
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

        logFailureSafely('api.middleware',"Optional authentication error:", error);

        return res.status(500).json({
            success: false,
            error: "Authentication check failed"
        });
    }
}

module.exports = optionalAuth;
