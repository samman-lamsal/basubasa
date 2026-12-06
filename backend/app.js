'use strict';
const {logError}=require('./services/safeErrorLog');
const safeErrorHandler=require('./middleware/safeErrorHandler');
const boundedFeedCursor=require('./middleware/boundedFeedCursor');
const reportBodyGuard=require('./middleware/reportBodyGuard');
const privateApiResponse=require('./middleware/privateApiResponse');
const requestTrace=require('./middleware/requestTrace');
const {parseEnvironment,allowsLocalOrigins}=require('./config/runtime');

// Construct only: no dotenv, database module import or listening socket here.
// Dependencies are internal bootstrap/test inputs, never HTTP request values.
function createApp({pool,loadRoute,express,helmet,cors,rateLimit,environment,signedVideoAssembly}={}) {
    if(!pool || typeof pool.query!=='function')throw new TypeError('Database query dependency required');
    if(loadRoute!==undefined && typeof loadRoute!=='function')throw new TypeError('Route loader must be a function');
    environment=parseEnvironment(environment===undefined ? process.env.NODE_ENV : environment);
    // Source-disabled staging injection only. Production must never acquire a
    // video commit capability merely because an environment flag was toggled.
    if (signedVideoAssembly !== undefined) {
        if (environment !== 'test' && environment !== 'staging')
            throw new Error('Signed video HTTP assembly is not authorized for this environment');
        const {isSignedVideoHttpAssembly} = require(
            '../review_proposals/r2VideoSignedHttpAttachmentAssembly_REVIEW_ONLY.cjs'
        );
        if (!isSignedVideoHttpAssembly(signedVideoAssembly))
            throw new TypeError('Source-issued signed video assembly required');
    }
    express=express || require('express');
    helmet=helmet || require('helmet');
    cors=cors || require('cors');
    rateLimit=rateLimit || require('express-rate-limit').rateLimit;
    loadRoute=loadRoute || (name=>require('./routes/'+name));
const authRoutes = loadRoute("auth");
const postRoutes = loadRoute("posts");
const commentsRoutes = loadRoute("comments");
const reactionsRoutes = loadRoute("reactions");
const followsRoutes = loadRoute("follows");
const profilesRoutes = loadRoute("profiles");
const reportsRoutes = loadRoute("reports");
const blocksRoutes = loadRoute("blocks");
const savedRoutes = loadRoute("saved");
const notificationsRoutes = loadRoute("notifications");
const searchRoutes = loadRoute("search");
const mediaRoutes = loadRoute("media");
const reelsRoutes = loadRoute("reels");
const moderationRoutes = loadRoute("moderation");

const app = express();
if (signedVideoAssembly !== undefined) {
    if (!app.locals || typeof app.locals !== 'object' ||
        Object.prototype.hasOwnProperty.call(app.locals, 'basubasaSignedVideoAssembly'))
        throw new TypeError('Invalid application locals for signed video assembly');
    Object.defineProperty(app.locals, 'basubasaSignedVideoAssembly', {
        value: signedVideoAssembly, writable: false, enumerable: false, configurable: false
    });
}

/*
 * Basubasa runs behind one Nginx reverse proxy.
 * This lets Express correctly identify the real client IP
 * for rate limiting and future logging.
 */
app.set("trust proxy", 1);

app.disable("x-powered-by");
app.use('/api', requestTrace);

app.use(helmet());
app.use('/api', privateApiResponse);

const allowedOrigins = new Set([
    "https://basubasa.com",
    "https://www.basubasa.com",
    // Owner-only operations hostname (same server and web app). It sits behind Cloudflare Access (owner email
    // only) and is not covered by the launch geo-block, so the operator in Nepal can run the site while Nepal
    // itself stays blocked. Listing it here only lets that host's own pages call the API.
    "https://admin.basubasa.com"
]);
// D26: private staging frontend origins. Only when NODE_ENV=staging, exact https origins (comma-separated);
// any malformed entry refuses app creation. Production keeps exactly the two origins above.
if (environment === 'staging' && process.env.BASUBASA_STAGING_FRONTEND_ORIGINS) {
    for (const entry of process.env.BASUBASA_STAGING_FRONTEND_ORIGINS.split(',')) {
        const o = entry.trim();
        if (!/^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)+(:\d{1,5})?$/.test(o)) throw new Error('Invalid BASUBASA_STAGING_FRONTEND_ORIGINS configuration');
        allowedOrigins.add(o);
    }
}

app.use(
    cors({
        origin(origin, callback) {
            // Allow server-to-server, curl and native/mobile requests.
            if (!origin) {
                return callback(null, true);
            }

            // Production frontend.
            if (allowedOrigins.has(origin)) {
                return callback(null, true);
            }

            // Local browser origins are restricted to development/test.
            if (
                allowsLocalOrigins(environment) && (
                /^http:\/\/localhost(:\d+)?$/.test(origin) ||
                /^http:\/\/127\.0\.0\.1(:\d+)?$/.test(origin))
            ) {
                return callback(null, true);
            }

            const error = new Error("Origin not allowed");
            error.status = 403;
            error.code = 'CORS_ORIGIN_DENIED';
            return callback(error);
        },

        methods: [
            "GET",
            "POST",
            "PATCH",
            "PUT",
            "DELETE",
            "OPTIONS"
        ],

        allowedHeaders: [
            "Content-Type",
            "Authorization",
            "Idempotency-Key"
        ]
    })
);

// D29 (REVIEW ONLY): layered, endpoint-specific limits (services/rateLimitPolicy.js). A per-IP flood ceiling for all
// traffic, per-account buckets for authenticated traffic (shared mobile IPs), per-IP buckets for logged-out traffic,
// a per-account content-write budget, and credential limits per IP and per target identifier.
const limiters = require('./services/rateLimitPolicy').buildLimiters({
    rateLimit, ipKeyGenerator: require('express-rate-limit').ipKeyGenerator, environment });
app.use("/api", limiters.ipCeiling);
app.use("/api", limiters.principal);
app.use("/api", limiters.writes);

// Credential-checking routes share one failed-attempt budget per IP (successes are not counted).
const authLimiter = limiters.credentialIp;

// Registration success must count against the limit (unlike login success).
// These limits are per client IP; add a server-verified challenge before ad launch.
const signupLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 8,
    skip: () => environment === "test",
    standardHeaders: "draft-7", legacyHeaders: false,
    message: { success: false, error: "Too many registrations. Try again later." }
});
const mailRequestLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 5,
    skip: () => environment === "test",
    standardHeaders: "draft-7", legacyHeaders: false,
    message: { success: false, error: "Too many email requests. Try again later." }
});
// PL-1: the public illegal-content notice endpoint accepts unauthenticated notices (DSA Art. 16), so it gets its own
// per-IP limit on top of the general API limit. Notices are never refused for lack of an account.
const publicNoticeLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: 10,
    skip: () => environment === "test",
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { success: false, error: "Too many notices from this network. Please try again later, or email the legal contact." }
});
app.post("/api/privacy/illegal-content-reports", publicNoticeLimiter);

app.use("/api/auth/login", authLimiter);
// These routes also compare passwords. Share the login limiter instance so
// switching credential endpoints cannot obtain a separate failed-attempt quota.
app.use("/api/auth/reactivate-account", authLimiter);
app.use("/api/auth/cancel-deletion", authLimiter);
app.use("/api/auth/request-deletion", authLimiter);
app.use("/api/auth/deactivate-account", authLimiter);
app.use("/api/auth/change-password", authLimiter);
app.use("/api/auth/register", signupLimiter);
app.use("/api/auth/resend-verification", mailRequestLimiter);
app.use("/api/auth/forgot-password", mailRequestLimiter);

// Reject throttled requests before allocating/parsing their JSON bodies.
// Preserve the existing parser size cap and all endpoint-specific limiters.
app.use(express.json({ limit: "1mb" }));
// Per-target-identifier failed-login budget needs the parsed email (credential stuffing from many IPs).
for (const p of ["/api/auth/login", "/api/auth/reactivate-account", "/api/auth/cancel-deletion"]) app.use(p, limiters.credentialId);
app.use(boundedFeedCursor);
app.use(reportBodyGuard);

app.use("/api/auth", authRoutes);
app.use("/api/account-settings", loadRoute("accountSettings"));
app.use("/api/account-settings/email/change", loadRoute("emailChange"));
app.use("/api/posts", postRoutes);
app.use("/api/comments", commentsRoutes);
app.use("/api/reactions", reactionsRoutes);
app.use("/api/follows", followsRoutes);
app.use("/api/profiles", profilesRoutes);
app.use("/api/reports", reportsRoutes);
app.use("/api/blocks", blocksRoutes);
app.use("/api/saved", savedRoutes);
app.use("/api/notifications", notificationsRoutes);
app.use("/api/search", searchRoutes);
app.use("/api/media", mediaRoutes);
app.use("/api/media", loadRoute("localMediaAuth"));
app.use("/api/media-review", loadRoute("mediaReview"));
app.use("/api/media-review", loadRoute("mediaReviewQueue"));
app.use("/api/reel-audio", loadRoute("reelAudioRights"));
app.use("/api/reels", reelsRoutes);
app.use("/api/music", loadRoute("music"));
// Stage 3B: feature-flagged, authenticated Stories API (default disabled).
app.use("/api/stories/video", loadRoute("storyVideoUploads"));
app.use("/api/stories", loadRoute("stories"));
// Stage 3D: disabled unless BOTH Story and Highlight flags are explicitly enabled.
app.use("/api/highlights", loadRoute("highlights"));
// FastTrack: independent Story reporting and moderation queue, flag off by default.
app.use("/api/reports/stories", loadRoute("storyReports").publicRouter);
app.use("/api/moderation/story-reports", loadRoute("storyReports").moderatorRouter);
app.use("/api/copyright", loadRoute("copyright"));
app.use("/api/moderation", moderationRoutes);
// International legal, privacy, GDPR/DSA, child-safety, ad-safety routes.
app.use("/api/privacy", loadRoute("privacy"));
// In-app appeals of moderation decisions (SQL 98).
app.use("/api/appeals", loadRoute("appeals"));
app.use("/api/ad-safety", loadRoute("adSafety"));

// Liveness is deliberately independent of PostgreSQL readiness. Existing
// /api/health remains the readiness check and retains its response contract.
app.get("/api/health/live", (req, res) => res.json({success:true,service:'socialapp-api'}));
app.get("/api/health", async (req, res) => {
    try {
        await pool.query("SELECT 1");

        return res.json({
            success: true,
            service: "socialapp-api",
            database: "ok"
        });

    } catch (error) {
        logError('api.health',error);

        return res.status(503).json({
            success: false,
            service: "socialapp-api",
            database: "unavailable"
        });
    }
});

// Unknown API endpoint.
app.use("/api", (req, res) => {
    return res.status(404).json({
        success: false,
        error: "API endpoint not found"
    });
});

// Final production-safe error handler.
app.use(safeErrorHandler);


return app;
}
module.exports={createApp};
