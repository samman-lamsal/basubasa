'use strict';
// D29 (REVIEW ONLY): endpoint-specific abuse limits that survive shared mobile IPs (CGNAT).
// Previously one 300 req / 15 min / IP bucket covered every /api call, so ~10 users behind one carrier IP exhausted it.
// Now:  (a) a high per-IP flood ceiling stays for everyone (scrapers, floods, token-rotation);
//       (b) authenticated traffic is bucketed per ACCOUNT (verified HS256 signature only, no DB) so neighbours on one IP
//           do not share a quota; unauthenticated traffic keeps a per-IP bucket (logged-out scraping);
//       (c) content writes have their own per-account budget (spam);
//       (d) password guessing is limited per IP AND per target identifier (credential stuffing across IPs).
// Registration and mail limits are unchanged (8/15 min and 5/h per IP). Limits are configurable only through validated
// integers within hard bounds; an invalid value refuses app creation (fail closed). nginx limit_req stays in front.
const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const { ACCESS_TOKEN_ALGORITHM, bearerToken, validAccessClaims } = require('./accessTokenPolicy');

const WINDOW_MS = 15 * 60 * 1000;
// name: [default, min, max] per 15-minute window.
const LIMITS = Object.freeze({
    IP_CEILING: [1500, 300, 20000],       // every /api request, per client IP (never per account)
    ANON_PER_IP: [300, 60, 5000],         // unauthenticated /api requests, per client IP (unchanged from before)
    ACCOUNT: [600, 100, 5000],            // authenticated /api requests, per account
    WRITES_PER_ACCOUNT: [120, 20, 1000],  // content-creating/mutating calls, per account
    LOGIN_FAILS_PER_IP: [30, 10, 200],    // failed credential checks per IP (was 10; CGNAT-safe, still bounded)
    LOGIN_FAILS_PER_ID: [8, 3, 50],       // failed credential checks per target email, from any IP
});

function limits(env = process.env) {
    const out = {};
    for (const [name, [def, min, max]] of Object.entries(LIMITS)) {
        const raw = env['BASUBASA_RATE_' + name];
        if (raw === undefined || raw === '') { out[name] = def; continue; }
        if (!/^[1-9][0-9]{0,5}$/.test(raw) || Number(raw) < min || Number(raw) > max)
            throw new Error('Invalid BASUBASA_RATE_' + name + ' configuration');
        out[name] = Number(raw);
    }
    if (out.ANON_PER_IP > out.IP_CEILING || out.ACCOUNT > out.IP_CEILING) throw new Error('Invalid rate limit ordering');
    return Object.freeze(out);
}

/** Account id from a correctly signed, unexpired access token; null otherwise. No DB access: revocation is still
 *  enforced by requireAuth. A forged or expired token falls back to the per-IP key, so it gains nothing. */
function verifiedAccount(req) {
    const token = bearerToken(req.headers?.authorization);
    if (!token || !process.env.JWT_ACCESS_SECRET) return null;
    try {
        const p = jwt.verify(token, process.env.JWT_ACCESS_SECRET, { algorithms: [ACCESS_TOKEN_ALGORITHM] });
        return validAccessClaims(p) ? p.sub : null;
    } catch { return null; }
}

function identifierKey(req) {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    if (!email || email.length > 255) return null;
    return 'id:' + crypto.createHmac('sha256', 'basubasa-login-limit').update(email).digest('hex');
}

const WRITE_PATHS = /^\/api\/(posts|comments|reactions|follows|reports|blocks|saved|reels|stories|highlights|media)(\/|$)/;

function buildLimiters({ rateLimit, ipKeyGenerator, environment, env = process.env }) {
    const L = limits(env);
    const skip = () => environment === 'test';
    const common = { windowMs: WINDOW_MS, standardHeaders: 'draft-7', legacyHeaders: false, skip };
    const msg = text => ({ success: false, error: text });
    const ipKey = req => 'ip:' + ipKeyGenerator(req.ip || '');
    return {
        limits: L,
        ipCeiling: rateLimit({ ...common, limit: L.IP_CEILING, keyGenerator: ipKey,
            message: msg('Too many requests. Please try again later.') }),
        principal: rateLimit({ ...common,
            keyGenerator: req => { const a = verifiedAccount(req); return a ? 'acct:' + a : ipKey(req); },
            limit: req => (verifiedAccount(req) ? L.ACCOUNT : L.ANON_PER_IP),
            message: msg('Too many requests. Please try again later.') }),
        writes: rateLimit({ ...common, limit: L.WRITES_PER_ACCOUNT,
            skip: req => skip() || req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS' || !WRITE_PATHS.test(req.originalUrl),
            keyGenerator: req => { const a = verifiedAccount(req); return a ? 'w:' + a : 'w' + ipKey(req); },
            message: msg('You are doing that too often. Please slow down.') }),
        credentialIp: rateLimit({ ...common, limit: L.LOGIN_FAILS_PER_IP, skipSuccessfulRequests: true, keyGenerator: ipKey,
            message: msg('Too many authentication attempts. Please try again later.') }),
        // Mounted after JSON parsing; requests without an email fall through to the route's own 400.
        credentialId: rateLimit({ ...common, limit: L.LOGIN_FAILS_PER_ID, skipSuccessfulRequests: true,
            skip: req => skip() || identifierKey(req) === null, keyGenerator: req => identifierKey(req),
            message: msg('Too many attempts for this account. Please wait 15 minutes or reset your password.') }),
    };
}

module.exports = { buildLimiters, limits, verifiedAccount, LIMITS, WINDOW_MS };
