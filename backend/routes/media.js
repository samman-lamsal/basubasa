
const { logError: logFailureSafely } = require('../services/safeErrorLog');
const { imageUploadMessage } = require('../services/publicFailure');
const express = require("express");
const multer = require("multer");
const sharp = require("sharp");
const crypto = require("crypto");
const fs = require("fs/promises");
const path = require("path");

const requireAuth = require("../middleware/auth");
const optionalAuth = require("../middleware/optionalAuth");
const { findPublicMedia } = require("../services/publicMediaAccess");
const { publicR2KeyBinding } = require("../services/publicR2KeyBinding");
const { publicR2HeadAttestation } = require("../services/publicR2HeadAttestation");
const { publicR2FinalEligibility } = require("../services/publicR2FinalEligibility");
const { getVerifiedPublicImage } = require("../services/verifiedPublicR2Image");
const { readVerifiedStoryRange } = require("../services/verifiedStoryMedia");
const { deliveryHoldClause } = require("../services/reelAudioDeliveryHold");
const { planPrivateRange, InvalidMediaRange } = require("../services/privateR2Range");

const requireUnrestricted = require("../middleware/requireUnrestricted");
const { limitAccountUpload } = require("../middleware/accountUploadLimiter");
const pool = require("../db");
const r2Storage = require("../services/r2Storage");
const mirrorUploadedMedia = require("../services/r2Mirror");
const { uploadVerified, cleanupUnreferenced } = require("../services/r2FirstMedia");
const mediaPublicUrl = require("../services/mediaPublicUrl");
const attestedImageRoute = require("../services/r2AttestedImageRouteReview");
const { requireImageReviewCutover } = require("../services/r2ImageReviewCutoverBinding");
const { MAX_SCANNABLE_IMAGE_BYTES } = require("../services/imageSafetyLimits");

const router = express.Router();

const IS_TEST =
    process.env.NODE_ENV === "test";

const MEDIA_ROOT = IS_TEST
    ? "/var/tmp/basubasa-media-test"
    : "/var/www/basubasa-media";

const POST_IMAGE_DIR =
    path.join(MEDIA_ROOT, "posts", "images");

const AVATAR_DIR =
    path.join(MEDIA_ROOT, "avatars");

const PUBLIC_BASE_URL =
    process.env.PUBLIC_BASE_URL || "https://basubasa.com";

const upload = multer({
    storage: multer.memoryStorage(),

    limits: {
        fileSize: 10 * 1024 * 1024,
        files: 1
    },

    fileFilter(req, file, callback) {
        const allowedTypes = new Set([
            "image/jpeg",
            "image/png",
            "image/webp"
        ]);

        if (!allowedTypes.has(file.mimetype)) {
            return callback(
                new Error("Only JPEG, PNG and WebP images are allowed")
            );
        }

        callback(null, true);
    }
});


const avatarUpload = multer({
    storage: multer.memoryStorage(),

    limits: {
        fileSize: 8 * 1024 * 1024,
        files: 1
    },

    fileFilter(req, file, callback) {
        const allowedTypes = new Set([
            "image/jpeg",
            "image/png",
            "image/webp"
        ]);

        if (!allowedTypes.has(file.mimetype)) {
            return callback(
                new Error("Only JPEG, PNG and WebP images are allowed")
            );
        }

        callback(null, true);
    }
});


// REVIEW ONLY: a single source-latched cutover must use EXECUTE-only
// quota for both cloud and local image requests. Do not let a release switch
// silently leave the old direct counter-DML path active for local uploads.
function gatedImageUploadLimiter(kind) {
    const legacy = limitAccountUpload(kind);
    return async function imageReviewQuotaBridge(req, res, next) {
        // Deny anonymous avatars before reserving quota or parsing multipart bytes.
        // The handler keeps its separate defense-in-depth check.
        if (kind === 'avatar' && req.user?.accountType !== 'normal') {
            res.set('Cache-Control', 'no-store');
            return res.status(403).json({
                success: false, error: 'Anonymous accounts do not have public avatars'
            });
        }
        if (!attestedImageRoute.isEnabledFor({
            cloudFirst: true, accountId: req.user?.id, accountType: req.user?.accountType
        })) return legacy(req, res, next);
        // Before cutover quota/multipart, require server-trusted session context.
        const sessionId = req.user?.sessionId;
        if (typeof sessionId !== 'string' ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(sessionId) ||
            !Number.isSafeInteger(req.user?.authVersion) || req.user.authVersion < 0) {
            res.set('Cache-Control', 'no-store');
            return res.status(401).json({ success: false, error: 'Session-bound authentication required' });
        }
        let assembly;
        try { assembly = requireImageReviewCutover(req); }
        catch (_) {
            res.set('Cache-Control', 'no-store');
            return res.status(503).json({ success: false, error: 'Upload service temporarily unavailable' });
        }
        try {
            return await (kind === 'image' ? assembly.imageLimiter : assembly.avatarLimiter)(req, res, next);
        } catch (_) {
            res.set('Cache-Control', 'no-store');
            return res.status(503).json({ success: false, error: 'Upload service temporarily unavailable' });
        }
    };
}

// POST /api/media/image
router.post(
    "/image",
    requireAuth,
    requireUnrestricted,
    gatedImageUploadLimiter("image"),
    upload.single("image"),
    async (req, res) => {
        if (!req.file) {
            return res.status(400).json({
                success: false,
                error: "Image file is required"
            });
        }

        const mediaId = crypto.randomUUID();
        const filename = `${mediaId}.webp`;

        const objectKey = `posts/images/${filename}`;
        const outputPath = path.join(POST_IMAGE_DIR, filename);
        const cloudFirst = require("../services/r2Rollout").shouldUseR2(req.user?.id, req.user?.accountType);
        const publicUrl = mediaPublicUrl({
            id: mediaId,
            storage_provider: cloudFirst ? "r2" : "local",
            object_key: objectKey
        });

        let fileCreated = false;
        let cloudUploadStarted = false;
        // The signed cutover retains uncertain R2 keys in its durable journal.
        // Never run the legacy unreferenced-object cleanup for that path.
        let signedCutoverStarted = false;
        let recordCreated = false;
        let recordAttempted = false;

        try {
            await fs.mkdir(
                POST_IMAGE_DIR,
                {
                    recursive: true,
                    mode: 0o700
                }
            );

            const image = sharp(req.file.buffer, {
                failOn: "error",
                limitInputPixels: 40000000
            });

            const metadata = await image.metadata();

            if (!["jpeg", "png", "webp"].includes(metadata.format)) {
                return res.status(400).json({
                    success: false,
                    error: "Unsupported image format"
                });
            }

            const info = await sharp(req.file.buffer, {
                failOn: "error",
                limitInputPixels: 40000000
            })
                .rotate()
                // 1920 px is sharp on phones and laptops and ~40% smaller than 2560 px, so feeds load faster.
                .resize({
                    width: 1920,
                    height: 1920,
                    fit: "inside",
                    withoutEnlargement: true
                })
                .webp({
                    quality: 80,
                    effort: 4
                })
                .toFile(outputPath);

            fileCreated = true;
            // Never world-readable, whatever the process umask: owner rw, group (basubasa-media: nginx + scanner) r.
            await fs.chmod(outputPath, 0o640);

            const stats = await fs.stat(outputPath);
            // The safety worker reads at most MAX_SCANNABLE_IMAGE_BYTES.
            // Refuse unscannable processed WebP before any R2 request, journal,
            // media row, or publication (applies to legacy and reviewed paths).
            if (stats.size > MAX_SCANNABLE_IMAGE_BYTES) {
                const e = new Error('Processed image exceeds safety scanner capacity');
                e.code = 'IMAGE_EXCEEDS_SAFETY_SCANNER_LIMIT';
                throw e;
            }

            // INACTIVE review-only cutover. The source release latch is false;
            // no environment variable can activate this without a separate
            // reviewed code change and PostgreSQL/R2 role acceptance.
            let media;
            if (cloudFirst && attestedImageRoute.isEnabledFor({
                cloudFirst, accountId: req.user.id, accountType: req.user.accountType
            })) {
                // Explicitly pre-validate the same reviewed assembly used by
                // quota middleware; fail before remote I/O if not installed.
                const assembly = requireImageReviewCutover(req);
                signedCutoverStarted = true;
                cloudUploadStarted = true;
                media = await assembly.attachPrivate({
                    principal: {
                        id: req.user.id, accountType: req.user.accountType,
                        authVersion: req.user.authVersion, sessionId: req.user.sessionId
                    },
                    purpose: 'post_image', mediaId, filePath: outputPath, objectKey,
                    sizeBytes: stats.size, width: info.width, height: info.height
                });
                // The assembly already verified the committed private receipt.
                // Never run the legacy INSERT in this branch.
                recordCreated = true;
            } else {
                if (cloudFirst) {
                    cloudUploadStarted = true;
                    await uploadVerified({
                        kind: "images",
                        key: objectKey,
                        filePath: outputPath,
                        contentType: "image/webp"
                    });
                }

                recordAttempted = true;
                const result = await pool.query(
                    `INSERT INTO media_assets (
                        id,
                        owner_account_id,
                        storage_provider,
                        object_key,
                        media_type,
                        mime_type,
                        size_bytes,
                        width,
                        height,
                        status
                    )
                    VALUES (
                        $1,
                        $2,
                        $7,
                        $3,
                        'image',
                        'image/webp',
                        $4,
                        $5,
                        $6,
                        'ready'
                    )
                    RETURNING
                        id,
                        object_key,
                        media_type,
                        mime_type,
                        size_bytes,
                        width,
                        height,
                        status,
                        created_at`,
                    [
                        mediaId,
                        req.user.id,
                        objectKey,
                        stats.size,
                        info.width,
                        info.height,
                        cloudFirst ? "r2" : "local"
                    ]
                );

                media = result.rows[0];
                recordCreated = true;
            }

            if (cloudFirst) {
                await fs.unlink(outputPath).catch(error => {
                    logFailureSafely('api.route', error);
                });
            } else {
                await mirrorUploadedMedia({
                    kind: "images",
                    key: objectKey,
                    filePath: outputPath,
                    contentType: "image/webp"
                });
            }

            return res.status(201).json({
                success: true,

                media: {
                    id: media.id,
                    type: media.media_type,
                    url: publicUrl,
                    reviewStatus: cloudFirst ? "pending" : null,
                    ownerPreviewUrl: cloudFirst
                        ? `${PUBLIC_BASE_URL}/api/media/r2/${media.id}`
                        : publicUrl,
                    mimeType: media.mime_type,
                    width: media.width,
                    height: media.height,
                    sizeBytes: Number(media.size_bytes),
                    status: media.status,
                    createdAt: media.created_at
                }
            });

        } catch (error) {
            // An INSERT can commit before its acknowledgement is lost. A local
            // file may already be referenced or held; HTTP must not unlink it.
            if (fileCreated && (cloudFirst || !recordAttempted)) {
                await fs.unlink(outputPath).catch(() => { });
            }
            if (!cloudFirst && recordAttempted) {
                res.set('Cache-Control', 'no-store');
                return res.status(409).json({
                    success: false,
                    code: 'MEDIA_UPLOAD_RECONCILIATION_REQUIRED',
                    error: 'Upload outcome needs review; do not retry automatically'
                });
            }
            if (cloudFirst && cloudUploadStarted && !recordCreated && !signedCutoverStarted) {
                // Legacy cleanup only; reviewed signed uploads require journal reconciliation.
                await cleanupUnreferenced([
                    { mediaId, kind: "images", key: objectKey }
                ]);
            }

            if (error?.code === 'IMAGE_EXCEEDS_SAFETY_SCANNER_LIMIT') {
                res.set('Cache-Control', 'no-store');
                return res.status(413).json({
                    success: false,
                    code: 'IMAGE_EXCEEDS_SAFETY_SCANNER_LIMIT',
                    error: 'Processed image exceeds the supported scan limit'
                });
            }

            // An ambiguous conditional PUT must never look like a routine
            // validation failure or trigger an automatic retry by the client.
            if (error?.code === "R2_UPLOAD_RECONCILIATION_REQUIRED" ||
                (cloudFirst && cloudUploadStarted && !recordCreated)) {
                // This also covers generic network timeouts and an uncertain
                // INSERT/COMMIT after the legacy PUT. Do not tell clients a
                // retry is safe merely because an SDK error has no special code.
                console.warn("Image R2 upload outcome requires reconciliation");
                return res.status(409).json({
                    success: false,
                    code: "R2_UPLOAD_RECONCILIATION_REQUIRED",
                    error: "Upload outcome needs review; do not retry automatically"
                });
            }
            logFailureSafely('api.route', "Image upload error:", error);

            return res.status(400).json({
                success: false,
                error: "Could not process image"
            });
        }
    }
);



// POST /api/media/avatar
router.post(
    "/avatar",
    requireAuth,
    requireUnrestricted,
    gatedImageUploadLimiter("avatar"),
    avatarUpload.single("avatar"),
    async (req, res) => {
        if (req.user.accountType !== "normal") {
            return res.status(403).json({
                success: false,
                error: "Anonymous accounts do not have public avatars"
            });
        }

        if (!req.file) {
            return res.status(400).json({
                success: false,
                error: "Avatar image is required"
            });
        }

        const mediaId = crypto.randomUUID();
        const filename = `${mediaId}.webp`;

        const objectKey = `avatars/${filename}`;
        const outputPath = path.join(AVATAR_DIR, filename);
        const cloudFirst = require("../services/r2Rollout").shouldUseR2(req.user?.id, req.user?.accountType);
        const publicUrl = mediaPublicUrl({
            id: mediaId,
            storage_provider: cloudFirst ? "r2" : "local",
            object_key: objectKey
        });

        let fileCreated = false;
        let cloudUploadStarted = false;
        // The signed cutover retains uncertain R2 keys in its durable journal.
        // Never run the legacy unreferenced-object cleanup for that path.
        let signedCutoverStarted = false;
        let recordCreated = false;
        let recordAttempted = false;

        try {
            await fs.mkdir(
                AVATAR_DIR,
                {
                    recursive: true,
                    mode: 0o700
                }
            );

            const metadata = await sharp(req.file.buffer, {
                failOn: "error",
                limitInputPixels: 40000000
            }).metadata();

            if (!["jpeg", "png", "webp"].includes(metadata.format)) {
                return res.status(400).json({
                    success: false,
                    error: "Unsupported image format"
                });
            }

            const info = await sharp(req.file.buffer, {
                failOn: "error",
                limitInputPixels: 40000000
            })
                .rotate()
                .resize({
                    width: 512,
                    height: 512,
                    fit: "cover",
                    position: "centre"
                })
                .webp({
                    quality: 82,
                    effort: 4
                })
                .toFile(outputPath);

            fileCreated = true;
            // Never world-readable, whatever the process umask: owner rw, group (basubasa-media: nginx + scanner) r.
            await fs.chmod(outputPath, 0o640);

            const stats = await fs.stat(outputPath);
            // The safety worker reads at most MAX_SCANNABLE_IMAGE_BYTES.
            // Refuse unscannable processed WebP before any R2 request, journal,
            // media row, or publication (applies to legacy and reviewed paths).
            if (stats.size > MAX_SCANNABLE_IMAGE_BYTES) {
                const e = new Error('Processed image exceeds safety scanner capacity');
                e.code = 'IMAGE_EXCEEDS_SAFETY_SCANNER_LIMIT';
                throw e;
            }

            // INACTIVE review-only cutover. The source release latch is false;
            // no environment variable can activate this without a separate
            // reviewed code change and PostgreSQL/R2 role acceptance.
            let media;
            if (cloudFirst && attestedImageRoute.isEnabledFor({
                cloudFirst, accountId: req.user.id, accountType: req.user.accountType
            })) {
                const assembly = requireImageReviewCutover(req);
                signedCutoverStarted = true;
                cloudUploadStarted = true;
                media = await assembly.attachPrivate({
                    principal: {
                        id: req.user.id, accountType: req.user.accountType,
                        authVersion: req.user.authVersion, sessionId: req.user.sessionId
                    },
                    purpose: 'avatar', mediaId, filePath: outputPath, objectKey,
                    sizeBytes: stats.size, width: info.width, height: info.height
                });
                // The assembly already verified the committed private receipt.
                // Never run the legacy INSERT in this branch.
                recordCreated = true;
            } else {
                if (cloudFirst) {
                    cloudUploadStarted = true;
                    await uploadVerified({
                        kind: "images",
                        key: objectKey,
                        filePath: outputPath,
                        contentType: "image/webp"
                    });
                }

                recordAttempted = true;
                const result = await pool.query(
                    `INSERT INTO media_assets (
                        id,
                        owner_account_id,
                        storage_provider,
                        object_key,
                        media_type,
                        purpose,
                        mime_type,
                        size_bytes,
                        width,
                        height,
                        status
                    )
                    VALUES (
                        $1,
                        $2,
                        $7,
                        $3,
                        'image',
                        'avatar',
                        'image/webp',
                        $4,
                        $5,
                        $6,
                        'ready'
                    )
                    RETURNING
                        id,
                        object_key,
                        media_type,
                        purpose,
                        mime_type,
                        size_bytes,
                        width,
                        height,
                        status,
                        created_at`,
                    [
                        mediaId,
                        req.user.id,
                        objectKey,
                        stats.size,
                        info.width,
                        info.height,
                        cloudFirst ? "r2" : "local"
                    ]
                );

                media = result.rows[0];
                recordCreated = true;
            }

            if (cloudFirst) {
                await fs.unlink(outputPath).catch(error => {
                    logFailureSafely('api.route', error);
                });
            } else {
                await mirrorUploadedMedia({
                    kind: "images",
                    key: objectKey,
                    filePath: outputPath,
                    contentType: "image/webp"
                });
            }

            return res.status(201).json({
                success: true,
                media: {
                    id: media.id,
                    type: media.media_type,
                    purpose: media.purpose,
                    url: publicUrl,
                    reviewStatus: cloudFirst ? "pending" : null,
                    ownerPreviewUrl: cloudFirst
                        ? `${PUBLIC_BASE_URL}/api/media/r2/${media.id}`
                        : publicUrl,
                    mimeType: media.mime_type,
                    width: media.width,
                    height: media.height,
                    sizeBytes: Number(media.size_bytes),
                    status: media.status,
                    createdAt: media.created_at
                }
            });

        } catch (error) {
            // Preserve the authoritative avatar after any attempted INSERT,
            // including uncertain commit or failure after the row was returned.
            if (fileCreated && (cloudFirst || !recordAttempted)) {
                await fs.unlink(outputPath).catch(() => { });
            }
            if (!cloudFirst && recordAttempted) {
                res.set('Cache-Control', 'no-store');
                return res.status(409).json({
                    success: false,
                    code: 'MEDIA_UPLOAD_RECONCILIATION_REQUIRED',
                    error: 'Upload outcome needs review; do not retry automatically'
                });
            }
            if (cloudFirst && cloudUploadStarted && !recordCreated && !signedCutoverStarted) {
                // Legacy cleanup only; reviewed signed uploads require journal reconciliation.
                await cleanupUnreferenced([
                    { mediaId, kind: "images", key: objectKey }
                ]);
            }

            if (error?.code === 'IMAGE_EXCEEDS_SAFETY_SCANNER_LIMIT') {
                res.set('Cache-Control', 'no-store');
                return res.status(413).json({
                    success: false,
                    code: 'IMAGE_EXCEEDS_SAFETY_SCANNER_LIMIT',
                    error: 'Processed image exceeds the supported scan limit'
                });
            }

            // An ambiguous conditional PUT must never look like a routine
            // validation failure or trigger an automatic retry by the client.
            if (error?.code === "R2_UPLOAD_RECONCILIATION_REQUIRED" ||
                (cloudFirst && cloudUploadStarted && !recordCreated)) {
                // This also covers generic network timeouts and an uncertain
                // INSERT/COMMIT after the legacy PUT. Do not tell clients a
                // retry is safe merely because an SDK error has no special code.
                console.warn("Avatar R2 upload outcome requires reconciliation");
                return res.status(409).json({
                    success: false,
                    code: "R2_UPLOAD_RECONCILIATION_REQUIRED",
                    error: "Upload outcome needs review; do not retry automatically"
                });
            }
            logFailureSafely('api.route', "Avatar upload error:", error);

            return res.status(400).json({
                success: false,
                error: "Could not process avatar"
            });
        }
    }
);



// Stage 2B3: authenticated private R2 proxy; each request revalidates the
// session, account privacy, follow/blocked state, moderation, and asset link.
// An Authorization header is REQUIRED. No signed R2 URL is disclosed.
const PRIVATE_R2_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Both authenticated paths use the same approval, scan, lifecycle and audience
// policy as public delivery. Pending uploads are receipts, not deliverable bytes.
function authenticatedR2Delivery(scope) {
    return async (req, res) => {
        res.set({
            'Cache-Control': 'private, no-store, max-age=0, must-revalidate', 'Pragma': 'no-cache',
            'CDN-Cache-Control': 'no-store', 'Surrogate-Control': 'no-store',
            'Referrer-Policy': 'no-referrer', 'Vary': 'Authorization',
            'X-Content-Type-Options': 'nosniff', 'Accept-Ranges': 'bytes',
            'Access-Control-Expose-Headers': 'Content-Range, Accept-Ranges, Content-Length'
        });
        const missing = () => res.status(404).json({ success: false, error: 'Media not found' });
        if (!PRIVATE_R2_UUID.test(req.params.mediaId) || req.user.accountType !== 'normal') return missing();
        let bytes;
        try {
            const lookup = () => require('../services/publicMediaAccess').findAuthorizedMedia(req.params.mediaId, req.user.id, scope);
            const media = await lookup();
            const binding = publicR2KeyBinding(media);
            if (!media || !binding) return missing();
            const plan = planPrivateRange({ mimeType: media.mime_type, size: Number(media.size_bytes), rangeHeader: req.get('Range') });
            if (media.mime_type === 'image/webp') {
                const head = await r2Storage.headObject(binding);
                bytes = await getVerifiedPublicImage({ media, binding, head, r2: r2Storage });
            } else {
                const verified = await readVerifiedStoryRange({ story: { ...media, media_id: media.id, scan_sha256: media.video_scan_sha256 }, r2: r2Storage, rangeHeader: req.get('Range') });
                bytes = verified.bytes;
            }
            if (!publicR2FinalEligibility(media, await lookup(), binding)) return missing();
            const state = await require('../services/readCapability').signedRead(pool, { user: req.user, operation: 'account' });
            if (state?.outcome !== 'ok' || state.account?.auth_version !== req.user.authVersion ||
                state.account.account_type !== 'normal' || !['active', 'restricted'].includes(state.account.status) ||
                !state.account.email_verified_at) return missing();
            if (req.aborted || res.destroyed) return;
            const retained = bytes;
            const clear = () => retained.fill(0);
            res.once('finish', clear); res.once('close', clear);
            res.set({ 'Content-Type': media.mime_type, 'Content-Length': String(plan.length) });
            if (plan.partial) res.set('Content-Range', plan.contentRange);
            res.status(plan.partial ? 206 : 200);
            const response = media.mime_type === 'image/webp' ? bytes.subarray(plan.start, plan.end + 1) : bytes;
            res.end(req.method === 'HEAD' ? undefined : response);
            bytes = null;
        } catch (error) {
            if (res.headersSent) { res.destroy(error); return; }
            if (error instanceof InvalidMediaRange) return res.sendStatus(416);
            logFailureSafely('api.route', 'Authenticated R2 delivery error:', error.name);
            return res.status(503).json({ success: false, error: 'Media temporarily unavailable' });
        } finally { if (bytes) bytes.fill(0); }
    };
}
router.get('/private/:mediaId', requireAuth, authenticatedR2Delivery('private'));
router.get('/r2/:mediaId', requireAuth, authenticatedR2Delivery('owner'));

// Public R2 delivery: disabled until moderation checks are complete.
router.get("/public/:mediaId", optionalAuth, async (req, res) => {
    let approvedVideo = null;
    let approvedImageBytes = null;
    res.set({
        "Cache-Control": "private, no-store, max-age=0, must-revalidate",
        "CDN-Cache-Control": "no-store",
        "Surrogate-Control": "no-store",
        "Pragma": "no-cache",
        "Vary": "Authorization",
        "Referrer-Policy": "no-referrer"
    });

    if (process.env.BASUBASA_PUBLIC_R2_DELIVERY !== "1") {
        return res.status(404).json({
            success: false,
            error: "Media not found"
        });
    }

    const mediaId = req.params.mediaId;

    if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(mediaId)
    ) {
        return res.status(404).json({
            success: false,
            error: "Media not found"
        });
    }

    try {
        const media = await findPublicMedia(
            mediaId,
            req.user?.id || null
        );

        if (!media) {
            return res.status(404).json({
                success: false,
                error: "Media not found"
            });
        }


        // Private R2 content must NEVER be redirected to an externally
        // usable signed URL (even for an approved follower).
        // A future authenticated streaming endpoint will serve it instead.
        if (media.owner_is_private === true && media.purpose !== "avatar") {
            return res.status(404).json({
                success: false,
                error: "Media not found"
            });
        }

        // BASUBASA_R2_PUBLIC_SAFETY_V1
        // Recheck moderation before issuing a signed public URL.
        const publicSafety = await pool.query(
            `SELECT 1
             FROM media_assets m
             JOIN media_safety_jobs j
               ON j.media_id = m.id
             WHERE m.id = $1
               ${deliveryHoldClause("m")}
               AND m.storage_provider = 'r2'
               AND m.status = 'ready'
               AND m.deleted_at IS NULL
               AND m.public_delivery_status = 'approved'
               AND m.public_delivery_approved_at IS NOT NULL
               -- Only the LATEST moderator decision authorizes new signed URLs.
               -- A prior approval must never override a later rejection/revocation.
               AND (
                   SELECT review.decision
                   FROM media_delivery_reviews review
                   WHERE review.media_id = m.id
                   ORDER BY review.created_at DESC, review.id DESC
                   LIMIT 1
               ) = 'approve'
               AND j.model_provider = 'openai'
               AND j.completed_at IS NOT NULL
               AND j.last_error_code IS NULL
               AND (
                   (
                       m.mime_type = 'image/webp'
                       AND j.status = 'clear'
                       AND j.result_summary->>'flagged' = 'false'
                       AND CASE
                           WHEN jsonb_typeof(
                               j.result_summary->'triggered_categories'
                           ) = 'array'
                           THEN jsonb_array_length(
                               j.result_summary->'triggered_categories'
                           ) = 0
                           ELSE false
                       END
                   )
                   OR
                   (
                       m.mime_type = 'video/mp4'
                       AND j.status = 'review'
                       AND j.result_summary->>'scan_type'
                           = 'sampled_video_frames'
                       AND (j.result_summary->>'frames_scanned')
                           ~ '^([1-9]|1[0-2])$'
                       AND j.result_summary->'further_review_required'
                           = 'true'::jsonb
                       AND CASE
                           WHEN jsonb_typeof(
                               j.result_summary->'review_frame_numbers'
                           ) = 'array'
                           THEN jsonb_array_length(
                               j.result_summary->'review_frame_numbers'
                           ) = 0
                           ELSE FALSE
                       END
                       AND CASE
                           WHEN jsonb_typeof(
                               j.result_summary->'flagged_frame_numbers'
                           ) = 'array'
                           THEN jsonb_array_length(
                               j.result_summary->'flagged_frame_numbers'
                           ) = 0
                           ELSE FALSE
                       END
                   )
               )
             LIMIT 1`,
            [mediaId]
        );

        if (publicSafety.rowCount !== 1) {
            return res.status(404).json({
                success: false,
                error: "Media not found"
            });
        }

        // Fail closed if the approved row points at a different R2 object.
        // Generic key-pattern checks cannot establish media-row ownership.
        const binding = publicR2KeyBinding(media);
        if (!binding) {
            return res.status(404).json({
                success: false,
                error: "Media not found"
            });
        }
        const { kind, key } = binding;

        // Before issuing a transferable URL, independently check that the
        // present R2 object's bounded size, MIME and ETag are consistent
        // with the approved media row. This does not establish SHA-256
        // identity or authorize public delivery by itself.
        const head = await r2Storage.headObject({ kind, key });
        if (!publicR2HeadAttestation(media, binding, head)) {
            return res.status(404).json({ success: false, error: "Media not found" });
        }

        // Image delivery MUST use the exact bytes attested by the safety
        // scan. R2 signed redirects bind only a key, not the scanned digest;
        // a same-size replacement could otherwise be served after approval.
        // This verifies a bounded conditional GET fully before any bytes
        // are returned to the viewer. Videos hash the complete object while
        // retaining only the requested bounded response range.
        if (media.mime_type === "image/webp") {
            approvedImageBytes = await getVerifiedPublicImage({
                media, binding, head, r2: r2Storage
            });
        }
        if (media.mime_type === 'video/mp4') {
            try {
                approvedVideo = await readVerifiedStoryRange({
                    story: { ...media, media_id: media.id, scan_sha256: media.video_scan_sha256 },
                    r2: r2Storage, rangeHeader: req.get('Range')
                });
            } catch (error) {
                if (error instanceof InvalidMediaRange) {
                    res.set('Content-Range', `bytes */${Number(media.size_bytes)}`);
                    return res.sendStatus(416);
                }
                throw error;
            }
        }

        // Recheck eligibility after remote I/O: moderation may have revoked
        // approval, an account may have been banned, or a viewer blocked
        // while the object was being verified.
        const finalMedia = await findPublicMedia(
            mediaId,
            req.user?.id || null
        );
        if (req.user) {
            const state = await require('../services/readCapability').signedRead(pool, { user: req.user, operation: 'account' });
            if (state?.outcome !== 'ok' || state.account?.auth_version !== req.user.authVersion ||
                !['active', 'restricted'].includes(state.account.status) || !state.account.email_verified_at) {
                if (approvedImageBytes) approvedImageBytes.fill(0);
                if (approvedVideo) approvedVideo.bytes.fill(0);
                return res.status(404).json({ success: false, error: 'Media not found' });
            }
        }
        if (!publicR2FinalEligibility(media, finalMedia, binding)) {
            if (approvedImageBytes) { approvedImageBytes.fill(0); approvedImageBytes = null; }
            if (approvedVideo) approvedVideo.bytes.fill(0);
            return res.status(404).json({
                success: false,
                error: "Media not found"
            });
        }

        if (approvedImageBytes) {
            const bytes = approvedImageBytes;
            approvedImageBytes = null;
            // Keep response bytes alive until the HTTP write completes, then
            // scrub them on both successful completion and disconnect.
            const clear = () => bytes.fill(0);
            res.once('finish', clear);
            res.once('close', clear);
            res.set("Content-Type", "image/webp");
            res.set("Content-Length", String(bytes.length));
            res.set("X-Content-Type-Options", "nosniff");
            // Express routes HEAD through this handler. Do not rely on the
            // transport layer to discard a body after the verified bytes have
            // been loaded: callers need the same headers without a payload.
            try { return res.status(200).end(req.method === "HEAD" ? undefined : bytes); }
            catch (error) { clear(); throw error; }
        }

        if (approvedVideo) {
            const { bytes, plan } = approvedVideo;
            res.set({
                'Content-Type': 'video/mp4', 'Content-Length': String(plan.length),
                'Accept-Ranges': 'bytes', 'Content-Range': plan.contentRange,
                'Access-Control-Expose-Headers': 'Content-Range, Accept-Ranges, Content-Length'
            });
            const clear = () => bytes.fill(0);
            res.once('finish', clear); res.once('close', clear);
            approvedVideo = null;
            return res.status(206).end(req.method === 'HEAD' ? undefined : bytes);
        }
        return res.status(404).json({ success: false, error: 'Media not found' });

    } catch (error) {
        logFailureSafely('api.route',
            "Public R2 media delivery error:",
            error.name
        );

        if (approvedImageBytes) approvedImageBytes.fill(0);
        if (approvedVideo) approvedVideo.bytes.fill(0);
        if (res.headersSent) { res.destroy(error); return; }
        return res.status(503).json({
            success: false,
            error: "Media temporarily unavailable"
        });
    }
});

// Multer-specific errors
router.use((error, req, res, next) => {
    if (error instanceof multer.MulterError) {
        if (error.code === "LIMIT_FILE_SIZE") {
            return res.status(413).json({
                success: false,
                error: req.path === "/avatar"
                    ? "Avatar cannot exceed 8 MB"
                    : "Image cannot exceed 10 MB"
            });
        }

        return res.status(400).json({
            success: false,
            error: "Invalid image upload"
        });
    }

    if (error) {
        return res.status(400).json({
            success: false,
            error: imageUploadMessage(error)
        });
    }

    next();
});


module.exports = router;
