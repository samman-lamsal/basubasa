const {logError}=require('../services/safeErrorLog');
const createRequest = require("../services/createRequestTransaction");
const {gifFailure}=require('../services/publicFailure');
const express = require("express");
const postIdentity = require("../services/postIdentity");
const { eligibleReelSQL, publicReelAuthor, authorizedReelReadSQL } = require("../services/reelReadPolicy");
const { feedOrder, rankFeedPage } = require("../services/feedRanking");
const accountWriterTransaction = require("../services/accountWriterTransaction");
const multer = require("multer");
const crypto = require("crypto");
const https = require("https");
const path = require("path");
const fs = require("fs/promises");
const { execFile } = require("child_process");
const { promisify } = require("util");
const { parseReelMusicSelection, lookupLicensedTrack } = require('../services/reelMusicSelection');
const { downloadPrivateTrack, musicTranscodeInputArgs } = require('../services/reelMusicAudio');

const pool = require("../db");
const { uploadVerified, cleanupUnreferenced } = require("../services/r2FirstMedia");
const mediaPublicUrl = require("../services/mediaPublicUrl");
const { reelMediaFields } = require("../services/mediaPlaybackReference");
const mirrorUploadedMedia = require("../services/r2Mirror");
const attestedReelRoute = require("../services/r2AttestedReelRouteReview");
const { requireSignedVideoWorker } = require("../services/r2VideoHttpWorkerPortReview");
const requireAuth = require("../middleware/auth");
const requireUnrestricted = require("../middleware/requireUnrestricted");
const { limitAccountUpload } = require("../middleware/accountUploadLimiter");
const optionalAuth = require("../middleware/optionalAuth");
const {
    getOrCreateAnonymousAlias
} = require("../services/anonymousAlias");

const router = express.Router();
router.use(postIdentity.identityResponseHeaders);
const execFileAsync = promisify(execFile);

const PUBLIC_BASE_URL =
    process.env.PUBLIC_BASE_URL || "https://basubasa.com";

const IS_TEST =
    process.env.NODE_ENV === "test";

const TEST_REEL_ROOT =
    process.env.BASUBASA_TEST_REEL_ROOT ||
    "/var/tmp/basubasa-reels-test";

const TEMP_DIR = IS_TEST
    ? path.join(TEST_REEL_ROOT, "tmp")
    : "/var/tmp/basubasa-reels";

const VIDEO_DIR = IS_TEST
    ? path.join(TEST_REEL_ROOT, "videos")
    : "/var/www/basubasa-media/reels/videos";

const THUMBNAIL_DIR = IS_TEST
    ? path.join(TEST_REEL_ROOT, "thumbnails")
    : "/var/www/basubasa-media/reels/thumbnails";

// Raw phone videos can be large. Basubasa normalizes them automatically.
const MAX_UPLOAD_BYTES = 500 * 1024 * 1024;

// Public Reel rules.
const MAX_DURATION_SECONDS = 60;

// Aim below the hard limit to leave MP4/container headroom.
const TARGET_OUTPUT_BYTES = 45_000_000;
const ABSOLUTE_OUTPUT_BYTES = 50_000_000;

const AUDIO_BITRATE_KBPS = 128;
const MAX_VIDEO_BITRATE_KBPS = 6000;
const MIN_VIDEO_BITRATE_KBPS = 500;

let reelProcessorBusy = false;

function acquireReelProcessor(req, res, next) {
    if (reelProcessorBusy) {
        res.set("Retry-After", "10");

        return res.status(503).json({
            success: false,
            error: "Reel processor is busy. Try again shortly."
        });
    }

    reelProcessorBusy = true;
    req.reelProcessorAcquired = true;

    next();
}

function releaseReelProcessor(req) {
    if (req.reelProcessorAcquired) {
        req.reelProcessorAcquired = false;
        reelProcessorBusy = false;
    }
}

// Check account allowance after acquiring the Reel processor.
// Release the lock immediately when admission is rejected.
const reelUploadLimiter = limitAccountUpload("reel");

async function limitReelUploadAndReleaseOnDenial(
    req,
    res,
    next
) {
    let admitted = false;

    try {
        await reelUploadLimiter(req, res, (error) => {
            if (error) {
                return next(error);
            }

            admitted = true;
            return next();
        });
    } catch (error) {
        return next(error);
    } finally {
        if (!admitted) {
            releaseReelProcessor(req);
        }
    }
}

function isUuid(value) {
    return (
        typeof value === "string" &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
    );
}

function publicReel(row) {
    const author = publicReelAuthor(row);
    if (!author) return null;
    return {
        id: row.id,
        caption: row.caption,
        durationMs: row.duration_ms,
        width: row.width,
        height: row.height,
        aspectRatio: "9:16",

        video: {
            ...reelMediaFields({
                id: row.video_media_id,
                storageProvider: row.video_storage_provider,
                objectKey: row.video_object_key
            }, row.owner_is_private === true),
            mimeType: row.video_mime_type,
            sizeBytes: Number(row.video_size_bytes)
        },

        thumbnail: {
            ...reelMediaFields({
                id: row.thumbnail_media_id,
                storageProvider: row.thumbnail_storage_provider,
                objectKey: row.thumbnail_object_key
            }, row.owner_is_private === true),
            mimeType: row.thumbnail_mime_type,
            sizeBytes: Number(row.thumbnail_size_bytes)
        },

        createdAt: row.created_at,

        likes: row.likes ?? 0,
        dislikes: row.dislikes ?? 0,
        commentCount: row.comment_count ?? 0,
        myReaction: row.my_reaction ?? null,
        isSaved: row.is_saved ?? false,

        author
    };
}


const storage = multer.diskStorage({
    destination(req, file, callback) {
        callback(null, TEMP_DIR);
    },

    filename(req, file, callback) {
        callback(
            null,
            `${crypto.randomUUID()}.upload`
        );
    }
});

const reelUpload = multer({
    storage,

    limits: {
        fileSize: MAX_UPLOAD_BYTES,
        files: 1,
        fields: 6
    }
});

async function safeUnlink(filePath) {
    if (!filePath) {
        return;
    }

    await fs.unlink(filePath).catch(() => {});
}

async function probeVideo(filePath) {
    const { stdout } = await execFileAsync(
        "ffprobe",
        [
            "-v", "error",
            "-show_entries",
            "format=duration:stream=index,codec_type,width,height",
            "-of", "json",
            filePath
        ],
        {
            timeout: 30000,
            maxBuffer: 4 * 1024 * 1024
        }
    );

    const data = JSON.parse(stdout);

    const videoStream =
        Array.isArray(data.streams)
            ? data.streams.find(
                stream => stream.codec_type === "video"
            )
            : null;

    const duration =
        Number(data.format?.duration);

    if (
        !videoStream ||
        !Number.isFinite(duration) ||
        duration <= 0 ||
        !Number.isInteger(videoStream.width) ||
        !Number.isInteger(videoStream.height) ||
        videoStream.width <= 0 ||
        videoStream.height <= 0
    ) {
        throw new Error("INVALID_VIDEO");
    }

    return {
        duration,
        width: videoStream.width,
        height: videoStream.height,
        hasAudio: data.streams.some(stream => stream.codec_type === 'audio')
    };
}

function calculateVideoBitrateKbps(durationSeconds) {
    const safeDuration = Math.max(
        1,
        Math.min(durationSeconds, MAX_DURATION_SECONDS)
    );

    /*
     * Work backwards from the 45 MB target.
     * Reserve bandwidth for AAC audio and MP4 overhead.
     */
    const targetTotalKbps = Math.floor(
        (TARGET_OUTPUT_BYTES * 8) /
        safeDuration /
        1000
    );

    return Math.max(
        MIN_VIDEO_BITRATE_KBPS,
        Math.min(
            MAX_VIDEO_BITRATE_KBPS,
            targetTotalKbps - AUDIO_BITRATE_KBPS - 160
        )
    );
}

async function transcodeReel(
    inputPath,
    outputPath,
    durationSeconds,
    videoBitrateKbps,
    musicOptions = null
) {
    const musicArgs = musicOptions
        ? musicTranscodeInputArgs(musicOptions.selection, musicOptions.path, musicOptions.hasOriginalAudio)
        : null;
    await execFileAsync(
        "ffmpeg",
        [
            "-hide_banner",
            "-loglevel", "error",
            "-y",

            "-i", inputPath,
            ...(musicArgs ? musicArgs.inputArgs : []),

            // Automatically trim long uploads.
            "-t", String(durationSeconds),

            ...(musicArgs ? musicArgs.mappingArgs : ["-map", "0:v:0", "-map", "0:a:0?"]),

            // Canonical Basubasa Reel format: exact 9:16.
            "-vf",
            "scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280,fps=30,format=yuv420p",

            "-c:v", "libx264",
            "-preset", "veryfast",
            "-profile:v", "high",

            "-b:v", `${videoBitrateKbps}k`,
            "-maxrate", `${videoBitrateKbps}k`,
            "-bufsize", `${videoBitrateKbps * 2}k`,

            "-c:a", "aac",
            "-b:a", `${AUDIO_BITRATE_KBPS}k`,
            "-ar", "48000",
            "-ac", "2",

            "-movflags", "+faststart",
            "-threads", "1",

            outputPath
        ],
        {
            timeout: 10 * 60 * 1000,
            maxBuffer: 4 * 1024 * 1024
        }
    );
}

// Used only by the source-disabled attested upload path. Verify the actual
// generated WebP frame rather than trusting the ffmpeg scale configuration.
async function probeThumbnail(filePath) {
    const { stdout } = await execFileAsync('ffprobe', [
        '-v','error','-select_streams','v:0','-show_entries',
        'stream=width,height,codec_name','-of','json',filePath
    ],{timeout:30000,maxBuffer:4*1024*1024});
    const stream=JSON.parse(stdout)?.streams?.[0];
    if (!stream || stream.codec_name!=='webp' ||
        !Number.isInteger(stream.width) || !Number.isInteger(stream.height) ||
        stream.width<1 || stream.height<1 || stream.width>8192 || stream.height>8192) {
        throw new Error('INVALID_REEL_THUMBNAIL_METADATA');
    }
    return {width:stream.width,height:stream.height};
}

async function createThumbnail(
    videoPath,
    outputPath,
    duration
) {
    const thumbnailTime =
        Math.max(
            0,
            Math.min(1, duration / 2)
        );

    await execFileAsync(
        "ffmpeg",
        [
            "-hide_banner",
            "-loglevel", "error",
            "-y",

            "-ss", String(thumbnailTime),
            "-i", videoPath,

            "-frames:v", "1",
            "-vf", "scale=360:640",

            "-c:v", "libwebp",
            "-lossless", "0",
            "-compression_level", "4",
            "-q:v", "75",

            outputPath
        ],
        {
            timeout: 60000,
            maxBuffer: 4 * 1024 * 1024
        }
    );
}

/*
 * PUT /api/reels/:reelId/reaction
 *
 * Add or change the logged-in user's Reel reaction.
 */

async function requireApprovedReelForInteraction(req, res, next) {
    const { reelId } = req.params;

    if (!isUuid(reelId)) {
        return res.status(400).json({
            success: false,
            error: "Invalid Reel ID"
        });
    }

    try {
        const result = await pool.query(
            authorizedReelReadSQL,
            [reelId, req.user.id]
        );

        if (result.rowCount === 0) {
            return res.status(404).json({
                success: false,
                error: "Reel not available"
            });
        }

        // Discovery only; the transaction rechecks this owner and the complete
        // visibility predicate after locking both accounts.
        req.reelMutationOwner = result.rows[0].account_id;
        return next();
    } catch (error) {
        logError('api.reels',"Reel visibility guard error:", error);

        return res.status(500).json({
            success: false,
            error: "Unable to check Reel availability"
        });
    }
}

async function lockReelInteraction(client, req) {
    const found = await client.query(authorizedReelReadSQL + ' FOR SHARE OF r, video, thumb',
        [req.params.reelId, req.user.id]);
    if (found.rowCount !== 1 || found.rows[0]?.account_id !== req.reelMutationOwner) {
        throw Object.assign(new Error('Reel not available'), {code:'REEL_INTERACTION_DENIED'});
    }
}

router.put(
    "/:reelId/reaction",
    requireAuth,
    requireUnrestricted,
    requireApprovedReelForInteraction,
    async (req, res) => {
        const { reelId } = req.params;
        const { reaction } = req.body;

        if (!isUuid(reelId)) {
            return res.status(400).json({
                success: false,
                error: "Invalid Reel ID"
            });
        }

        if (
            !["like", "dislike"].includes(
                reaction
            )
        ) {
            return res.status(400).json({
                success: false,
                error:
                    "Reaction must be like or dislike"
            });
        }

        let rejection;
        const reject = (status, body) => {
            rejection = Object.assign(new Error(body.error), { status, body });
            throw rejection;
        };
        try {
            const payload = await accountWriterTransaction(pool, [req.user.id, req.reelMutationOwner], async (client) => {
            await lockReelInteraction(client, req);
            const reelResult =
                await client.query(
                    `SELECT id, account_id
                     FROM reels
                     WHERE id = $1
                       AND deleted_at IS NULL
                     LIMIT 1 FOR UPDATE`,
                    [reelId]
                );

            if (reelResult.rowCount === 0) {
                return reject(404, {
                    success: false,
                    error: "Reel not found"
                });
            }

            const reelOwnerId =
                reelResult.rows[0].account_id;

            /*
             * Blocked accounts cannot interact.
             */
            if (
                reelOwnerId !== req.user.id
            ) {
                const blockResult =
                    await client.query(
                        `SELECT 1
                         FROM blocks
                         WHERE
                             (
                                 blocker_account_id = $1
                                 AND blocked_account_id = $2
                             )
                             OR
                             (
                                 blocker_account_id = $2
                                 AND blocked_account_id = $1
                             )
                         LIMIT 1`,
                        [
                            req.user.id,
                            reelOwnerId
                        ]
                    );

                if (
                    blockResult.rowCount > 0
                ) {
                    return reject(403, {
                        success: false,
                        error:
                            "You cannot interact with this user"
                    });
                }
            }

            let anonymousAliasId = null;

            if (
                req.user.accountType ===
                "anonymous"
            ) {
                const alias =
                    await getOrCreateAnonymousAlias(
                        client,
                        req.user.id,
                        reelId
                    );

                anonymousAliasId =
                    alias.id;
            }

            const existingReaction =
                await client.query(
                    `SELECT reaction
                     FROM reel_reactions
                     WHERE account_id = $1
                       AND reel_id = $2`,
                    [
                        req.user.id,
                        reelId
                    ]
                );

            const previousReaction =
                existingReaction.rowCount > 0
                    ? existingReaction
                        .rows[0].reaction
                    : null;

            const result =
                await client.query(
                    `INSERT INTO reel_reactions
                        (
                            account_id,
                            reel_id,
                            reaction
                        )
                     VALUES ($1, $2, $3)

                     ON CONFLICT
                        (account_id, reel_id)

                     DO UPDATE SET
                        reaction =
                            EXCLUDED.reaction,
                        created_at = NOW()

                     RETURNING
                        reel_id,
                        reaction,
                        created_at`,
                    [
                        req.user.id,
                        reelId,
                        reaction
                    ]
                );

            /*
             * Notify only when the reaction
             * actually changed.
             */
            if (
                reelOwnerId !== req.user.id &&
                previousReaction !== reaction
            ) {
                await client.query(
                    `DELETE FROM notifications
                     WHERE recipient_account_id = $1
                       AND actor_account_id = $2
                       AND reel_id = $3
                       AND type IN (
                           'like',
                           'dislike'
                       )`,
                    [
                        reelOwnerId,
                        req.user.id,
                        reelId
                    ]
                );

                const notificationWrite = postIdentity.identityInsert("notification",
                    postIdentity.freshActorMode(req.user.accountType, anonymousAliasId));
                await client.query(
                    `INSERT INTO notifications
                        (
                            recipient_account_id,
                            actor_account_id,
                            actor_anonymous_alias_id,
                            type,
                            reel_id${notificationWrite.column}
                        )
                     VALUES (
                         $1,
                         $2,
                         $3,
                         $4,
                         $5${notificationWrite.value}
                     )`,
                    [
                        reelOwnerId,
                        req.user.id,
                        anonymousAliasId,
                        reaction,
                        reelId
                    ]
                );
            }

            const counts =
                await client.query(
                    `SELECT
                        COUNT(*) FILTER (
                            WHERE reaction = 'like'
                        )::int AS likes,

                        COUNT(*) FILTER (
                            WHERE reaction = 'dislike'
                        )::int AS dislikes

                     FROM reel_reactions
                     WHERE reel_id = $1`,
                    [reelId]
                );

            return {
                success: true,

                reaction: {
                    reelId:
                        result.rows[0]
                            .reel_id,

                    type:
                        result.rows[0]
                            .reaction,

                    createdAt:
                        result.rows[0]
                            .created_at
                },

                likes:
                    counts.rows[0].likes,

                dislikes:
                    counts.rows[0]
                        .dislikes
            };
            }, {user:req.user, allowRestricted:false});
            return res.status(200).json(payload);

        } catch (error) {
            if (error.code === 'SOCIAL_AUTHORIZATION_DENIED') return res.status(401).json({success:false,error:'Mutation authorization is no longer valid'});
            if (error.code === 'REEL_INTERACTION_DENIED') return res.status(404).json({success:false,error:'Reel not available'});
            if (error === rejection) return res.status(rejection.status).json(rejection.body);
            logError('api.reels',
                "Reel reaction error:",
                error
            );

            return res.status(500).json({
                success: false,
                error:
                    "Could not save Reel reaction"
            });
        }
    }
);


/*
 * DELETE /api/reels/:reelId/reaction
 */
router.delete(
    "/:reelId/reaction",
    requireAuth,
    // This response contains aggregate reaction counts: do not reveal them
    // to a caller who cannot see the Reel.
    requireApprovedReelForInteraction,
    async (req, res) => {
        const { reelId } =
            req.params;

        if (!isUuid(reelId)) {
            return res.status(400).json({
                success: false,
                error: "Invalid Reel ID"
            });
        }

        try {
            const outcome = await accountWriterTransaction(pool, [req.user.id, req.reelMutationOwner], async client => {
            await lockReelInteraction(client, req);
            const result =
                await client.query(
                    `DELETE FROM reel_reactions
                     WHERE account_id = $1
                       AND reel_id = $2
                     RETURNING reel_id`,
                    [
                        req.user.id,
                        reelId
                    ]
                );

            /*
             * Removing the reaction removes its
             * corresponding notification too.
             */
            await client.query(
                `DELETE FROM notifications
                 WHERE actor_account_id = $1
                   AND reel_id = $2
                   AND type IN (
                       'like',
                       'dislike'
                   )`,
                [
                    req.user.id,
                    reelId
                ]
            );

            const counts =
                await client.query(
                    `SELECT
                        COUNT(*) FILTER (
                            WHERE reaction = 'like'
                        )::int AS likes,

                        COUNT(*) FILTER (
                            WHERE reaction = 'dislike'
                        )::int AS dislikes

                     FROM reel_reactions
                     WHERE reel_id = $1`,
                    [reelId]
                );

            return {removed: result.rowCount > 0,
                likes: counts.rows[0].likes, dislikes: counts.rows[0].dislikes};
            }, {user:req.user, allowRestricted:true});
            return res.json({success:true,...outcome});

        } catch (error) {
            if (error.code === 'SOCIAL_AUTHORIZATION_DENIED') return res.status(401).json({success:false,error:'Mutation authorization is no longer valid'});
            if (error.code === 'REEL_INTERACTION_DENIED') return res.status(404).json({success:false,error:'Reel not available'});
            logError('api.reels',
                "Remove Reel reaction error:",
                error
            );

            return res.status(500).json({
                success: false,
                error:
                    "Could not remove Reel reaction"
            });
        }
    }
);


/*
 * POST /api/reels/:reelId/save
 */
router.post(
    "/:reelId/save",
    requireAuth,
    requireApprovedReelForInteraction,
    async (req, res) => {
        const { reelId } =
            req.params;

        if (!isUuid(reelId)) {
            return res.status(400).json({
                success: false,
                error: "Invalid Reel ID"
            });
        }

        let rejection;
        const reject=(status,body)=>{rejection=Object.assign(new Error(body.error),{status,body});throw rejection;};
        try {
            const payload=await accountWriterTransaction(pool,[req.user.id,req.reelMutationOwner],async client=>{
            await lockReelInteraction(client,req);
            const reelResult =
                await client.query(
                    `SELECT id, account_id
                     FROM reels
                     WHERE id = $1
                       AND deleted_at IS NULL
                     LIMIT 1`,
                    [reelId]
                );

            if (
                reelResult.rowCount === 0
            ) {
                return reject(404,{
                    success: false,
                    error: "Reel not found"
                });
            }

            const reelOwnerId =
                reelResult.rows[0]
                    .account_id;

            if (
                reelOwnerId !== req.user.id
            ) {
                const blockResult =
                    await client.query(
                        `SELECT 1
                         FROM blocks
                         WHERE
                             (
                                 blocker_account_id = $1
                                 AND blocked_account_id = $2
                             )
                             OR
                             (
                                 blocker_account_id = $2
                                 AND blocked_account_id = $1
                             )
                         LIMIT 1`,
                        [
                            req.user.id,
                            reelOwnerId
                        ]
                    );

                if (
                    blockResult.rowCount > 0
                ) {
                    return reject(403,{
                        success: false,
                        error:
                            "You cannot save this Reel"
                    });
                }
            }

            const result =
                await client.query(
                    `INSERT INTO saved_reels
                        (
                            account_id,
                            reel_id
                        )
                     VALUES ($1, $2)
                     ON CONFLICT DO NOTHING
                     RETURNING created_at`,
                    [
                        req.user.id,
                        reelId
                    ]
                );

            return {
                success: true,
                saved: true,
                alreadySaved:
                    result.rowCount === 0
            };

            },{user:req.user,allowRestricted:true});
            return res.json(payload);
        } catch (error) {
            if(error===rejection)return res.status(rejection.status).json(rejection.body);
            if(error.code==='SOCIAL_AUTHORIZATION_DENIED')return res.status(401).json({success:false,error:'Mutation authorization is no longer valid'});
            if(error.code==='REEL_INTERACTION_DENIED')return res.status(404).json({success:false,error:'Reel not available'});
            logError('api.reels',
                "Save Reel error:",
                error
            );

            return res.status(500).json({
                success: false,
                error:
                    "Could not save Reel"
            });
        }
    }
);


/*
 * DELETE /api/reels/:reelId/save
 */
router.delete(
    "/:reelId/save",
    requireAuth,
    async (req, res) => {
        const { reelId } =
            req.params;

        if (!isUuid(reelId)) {
            return res.status(400).json({
                success: false,
                error: "Invalid Reel ID"
            });
        }

        let rejection;
        const reject=(status,body)=>{rejection=Object.assign(new Error(body.error),{status,body});throw rejection;};
        try {
            const payload=await accountWriterTransaction(pool,[req.user.id],async client=>{
            const result =
                await client.query(
                    `DELETE FROM saved_reels
                     WHERE account_id = $1
                       AND reel_id = $2`,
                    [
                        req.user.id,
                        reelId
                    ]
                );

            return {
                success: true,
                saved: false,
                removed:
                    result.rowCount > 0
            };

            },{user:req.user,allowRestricted:true});
            return res.json(payload);
        } catch (error) {
            if(error===rejection)return res.status(rejection.status).json(rejection.body);
            if(error.code==='SOCIAL_AUTHORIZATION_DENIED')return res.status(401).json({success:false,error:'Mutation authorization is no longer valid'});
            if(error.code==='REEL_INTERACTION_DENIED')return res.status(404).json({success:false,error:'Reel not available'});
            logError('api.reels',
                "Unsave Reel error:",
                error
            );

            return res.status(500).json({
                success: false,
                error:
                    "Could not remove saved Reel"
            });
        }
    }
);




/*
 * KLIPY catalogue proxy.
 *
 * The KLIPY app key stays on the Basubasa server.
 * Browsers never receive it.
 */

function klipyInteger(value, fallback, min, max) {
    const parsed = Number.parseInt(value, 10);

    if (!Number.isInteger(parsed)) {
        return fallback;
    }

    return Math.min(max, Math.max(min, parsed));
}


function fetchKlipyJson(endpoint, params = {}) {
    const appKey =
        typeof process.env.KLIPY_API_KEY === "string"
            ? process.env.KLIPY_API_KEY.trim()
            : "";

    if (!appKey) {
        const error =
            new Error("KLIPY API is not configured");

        error.statusCode = 503;
        throw error;
    }

    const url =
        new URL(
            `https://api.klipy.com/api/v1/${encodeURIComponent(appKey)}/gifs/${endpoint}`
        );

    for (const [key, value] of Object.entries(params)) {
        if (
            value !== null &&
            value !== undefined &&
            value !== ""
        ) {
            url.searchParams.set(
                key,
                String(value)
            );
        }
    }

    let deadline;
    return new Promise((resolve, reject) => {
        const request =
            https.get(
                url,
                {
                    headers: {
                        Accept: "application/json",
                        "User-Agent":
                            "Basubasa/1.0"
                    }
                },
                (response) => {
                    let raw = "";
                    response.on('error', reject);
                    response.on('aborted', () => reject(new Error('KLIPY response interrupted')));

                    response.setEncoding("utf8");

                    response.on(
                        "data",
                        (chunk) => {
                            raw += chunk;

                            if (
                                raw.length >
                                5 * 1024 * 1024
                            ) {
                                request.destroy(
                                    new Error(
                                        "KLIPY response too large"
                                    )
                                );
                            }
                        }
                    );

                    response.on(
                        "end",
                        () => {
                            let body;

                            try {
                                body =
                                    JSON.parse(raw);
                            } catch {
                                const error =
                                    new Error(
                                        "Invalid response from KLIPY"
                                    );

                                error.statusCode = 502;
                                reject(error);
                                return;
                            }

                            if (
                                !response.statusCode ||
                                response.statusCode < 200 ||
                                response.statusCode >= 300 ||
                                !body || typeof body !== 'object' || Array.isArray(body) || body.result !== true
                            ) {
                                const error =
                                    new Error(
                                        "KLIPY request failed"
                                    );

                                error.statusCode = 502;
                                reject(error);
                                return;
                            }

                            resolve(body);
                        }
                    );
                }
            );

        request.setTimeout(
            10000,
            () => {
                request.destroy(
                    new Error(
                        "KLIPY request timed out"
                    )
                );
            }
        );

        request.on(
            "error",
            reject
        );
        // A socket inactivity timer alone permits an indefinitely slow stream.
        deadline = setTimeout(() => request.destroy(new Error('KLIPY deadline exceeded')), 10000);
        deadline.unref?.();
    }).finally(() => clearTimeout(deadline));
}


function publicKlipyCatalogGif(item) {
    if (
        !item ||
        typeof item !== "object" ||
        item.type !== "gif"
    ) {
        return null;
    }

    const file =
        item.file || {};

    const main =
        file.md?.gif ||
        file.hd?.gif ||
        file.sm?.gif ||
        file.md?.webp ||
        file.hd?.webp;

    const preview =
        file.sm?.webp ||
        file.xs?.webp ||
        file.sm?.gif ||
        file.xs?.gif ||
        main;

    if (
        !main ||
        typeof main.url !== "string"
    ) {
        return null;
    }

    return {
        provider: "klipy",
        id: String(item.id),
        slug:
            typeof item.slug === "string"
                ? item.slug
                : null,
        title:
            typeof item.title === "string"
                ? item.title
                : "",
        url: main.url,
        previewUrl:
            typeof preview?.url === "string"
                ? preview.url
                : main.url,
        width:
            Number(main.width) || null,
        height:
            Number(main.height) || null
    };
}


function publicKlipyCatalog(body) {
    const data =
        body?.data &&
        typeof body.data === "object"
            ? body.data
            : {};

    const rawItems =
        Array.isArray(data.data)
            ? data.data
            : [];

    return {
        items:
            rawItems
                .map(publicKlipyCatalogGif)
                .filter(Boolean),

        page:
            Number(data.current_page) || 1,

        perPage:
            Number(data.per_page) || 24,

        hasNext:
            data.has_next === true
    };
}


/*
 * GET /api/reels/klipy/gifs/trending
 */
router.get(
    "/klipy/gifs/trending",
    requireAuth,
    async (req, res) => {
        try {
            const page =
                klipyInteger(
                    req.query.page,
                    1,
                    1,
                    1000
                );

            const perPage =
                klipyInteger(
                    req.query.perPage ??
                    req.query.per_page,
                    24,
                    8,
                    50
                );

            const result =
                await fetchKlipyJson(
                    "trending",
                    {
                        page,
                        per_page: perPage,
                        content_filter:
                            "medium"
                    }
                );

            return res.json({
                success: true,
                ...publicKlipyCatalog(result)
            });

        } catch (error) {
            logError('api.reels',
                "KLIPY trending error:",
                error
            );

            return res
                .status(
                    gifFailure(error).status
                )
                .json({
                    success: false,
                    error:
                        gifFailure(error).message
                });
        }
    }
);


/*
 * GET /api/reels/klipy/gifs/search?q=hello
 */
router.get(
    "/klipy/gifs/search",
    requireAuth,
    async (req, res) => {
        try {
            const q =
                typeof req.query.q === "string"
                    ? req.query.q.trim()
                    : "";

            if (!q) {
                return res.status(400).json({
                    success: false,
                    error:
                        "Search query is required"
                });
            }

            if (q.length > 100) {
                return res.status(400).json({
                    success: false,
                    error:
                        "Search query is too long"
                });
            }

            const page =
                klipyInteger(
                    req.query.page,
                    1,
                    1,
                    1000
                );

            const perPage =
                klipyInteger(
                    req.query.perPage ??
                    req.query.per_page,
                    24,
                    8,
                    50
                );

            const result =
                await fetchKlipyJson(
                    "search",
                    {
                        q,
                        page,
                        per_page: perPage,
                        content_filter:
                            "medium"
                    }
                );

            return res.json({
                success: true,
                query: q,
                ...publicKlipyCatalog(result)
            });

        } catch (error) {
            logError('api.reels',
                "KLIPY search error:",
                error
            );

            return res
                .status(
                    gifFailure(error,true).status
                )
                .json({
                    success: false,
                    error:
                        gifFailure(error,true).message
                });
        }
    }
);


/*
 * KLIPY GIF helpers.
 *
 * Only official KLIPY media-delivery hosts are
 * accepted. We preserve the provider URL instead
 * of downloading/rehosting the GIF.
 */
function normalizeKlipyGif(input) {
    if (
        input === null ||
        input === undefined
    ) {
        return {
            ok: true,
            gif: null
        };
    }

    if (
        typeof input !== "object" ||
        Array.isArray(input)
    ) {
        return {
            ok: false,
            error: "Invalid GIF"
        };
    }

    const provider =
        typeof input.provider === "string"
            ? input.provider
                .trim()
                .toLowerCase()
            : "";

    let providerId = "";

    if (
        typeof input.id === "string" ||
        typeof input.id === "number"
    ) {
        providerId =
            String(input.id).trim();
    }

    const url =
        typeof input.url === "string"
            ? input.url.trim()
            : "";

    let previewUrl = null;

    if (
        input.previewUrl !== null &&
        input.previewUrl !== undefined
    ) {
        if (
            typeof input.previewUrl !==
            "string"
        ) {
            return {
                ok: false,
                error:
                    "Invalid GIF preview URL"
            };
        }

        previewUrl =
            input.previewUrl.trim();
    }


    if (provider !== "klipy") {
        return {
            ok: false,
            error:
                "Only KLIPY GIFs are supported"
        };
    }

    if (
        !providerId ||
        providerId.length > 255
    ) {
        return {
            ok: false,
            error:
                "Invalid KLIPY GIF ID"
        };
    }

    const allowedHosts =
        new Set([
            "static.klipy.com",
            "static1.klipy.com",
            "static2.klipy.com"
        ]);

    function validKlipyMediaUrl(value) {
        if (
            typeof value !== "string" ||
            !value ||
            value.length > 2048
        ) {
            return false;
        }

        try {
            const parsed =
                new URL(value);

            return (
                parsed.protocol === "https:" &&
                allowedHosts.has(
                    parsed.hostname
                        .toLowerCase()
                ) &&
                !parsed.username &&
                !parsed.password
            );

        } catch {
            return false;
        }
    }


    if (!validKlipyMediaUrl(url)) {
        return {
            ok: false,
            error:
                "Invalid KLIPY GIF URL"
        };
    }

    if (
        previewUrl !== null &&
        !validKlipyMediaUrl(
            previewUrl
        )
    ) {
        return {
            ok: false,
            error:
                "Invalid KLIPY GIF preview URL"
        };
    }


    return {
        ok: true,

        gif: {
            provider: "klipy",
            id: providerId,
            url,
            previewUrl
        }
    };
}


function publicReelCommentGif(comment) {
    if (!comment.gif_provider) {
        return null;
    }

    return {
        provider:
            comment.gif_provider,

        id:
            comment.gif_provider_id,

        url:
            comment.gif_url,

        previewUrl:
            comment.gif_preview_url
    };
}


/*
 * POST /api/reels/:reelId/comments
 *
 * Create a Reel comment or reply.
 */
router.post(
    "/:reelId/comments",
    requireAuth,
    requireUnrestricted,
    requireApprovedReelForInteraction,
    async (req, res) => {
        const { reelId } = req.params;

        const {
            content = null,
            gif = null,
            parentCommentId = null
        } = req.body;

        if (!isUuid(reelId)) {
            return res.status(400).json({
                success: false,
                error: "Invalid Reel ID"
            });
        }

        if (
            parentCommentId !== null &&
            !isUuid(parentCommentId)
        ) {
            return res.status(400).json({
                success: false,
                error: "Invalid parent comment ID"
            });
        }

        if (
            content !== null &&
            content !== undefined &&
            typeof content !== "string"
        ) {
            return res.status(400).json({
                success: false,
                error:
                    "Invalid comment content"
            });
        }

        const cleanContent =
            typeof content === "string"
                ? content.trim()
                : "";

        const gifResult =
            normalizeKlipyGif(gif);

        if (!gifResult.ok) {
            return res.status(400).json({
                success: false,
                error: gifResult.error
            });
        }

        const normalizedGif =
            gifResult.gif;

        const hasText =
            cleanContent.length > 0;

        const hasGif =
            normalizedGif !== null;


        /*
         * A comment is exactly one of:
         * text OR GIF.
         */
        if (
            (hasText && hasGif) ||
            (!hasText && !hasGif)
        ) {
            return res.status(400).json({
                success: false,
                error:
                    "Comment must contain either text or one GIF"
            });
        }

        if (
            hasText &&
            cleanContent.length > 3000
        ) {
            return res.status(400).json({
                success: false,
                error:
                    "Comment cannot exceed 3000 characters"
            });
        }

        let rejection;
        const reject = (status, body) => {
            rejection = Object.assign(new Error(body.error), { status, body });
            throw rejection;
        };
        try {
            const request = createRequest.prepare(req,'reel_comment_create',[req.user.accountType,reelId.toLowerCase(),parentCommentId?.toLowerCase()??null,cleanContent,normalizedGif]);
            let parentOwner = null;
            if (parentCommentId) {
                const discovered = await pool.query(`SELECT account_id FROM reel_comments
                    WHERE id=$1 AND reel_id=$2 AND deleted_at IS NULL`, [parentCommentId,reelId]);
                if (discovered.rowCount !== 1) return res.status(400).json({success:false,error:'Invalid parent comment'});
                parentOwner = discovered.rows[0].account_id;
            }
            const accounts = [req.user.id, req.reelMutationOwner, ...(parentOwner ? [parentOwner] : [])];
            const payload = await createRequest.run(pool, accounts, async (client) => {
            await lockReelInteraction(client, req);

            const reelResult =
                await client.query(
                    `SELECT
                        id,
                        account_id
                     FROM reels
                     WHERE id = $1
                       AND deleted_at IS NULL
                     LIMIT 1`,
                    [reelId]
                );

            if (
                reelResult.rowCount === 0
            ) {
                return reject(404, {
                    success: false,
                    error: "Reel not found"
                });
            }

            const reelOwnerId =
                reelResult.rows[0]
                    .account_id;


            /*
             * Cannot interact across a block
             * between commenter and Reel owner.
             */
            if (
                reelOwnerId !== req.user.id
            ) {
                const blockResult =
                    await client.query(
                        `SELECT 1
                         FROM blocks
                         WHERE
                             (
                                 blocker_account_id = $1
                                 AND blocked_account_id = $2
                             )
                             OR
                             (
                                 blocker_account_id = $2
                                 AND blocked_account_id = $1
                             )
                         LIMIT 1`,
                        [
                            req.user.id,
                            reelOwnerId
                        ]
                    );

                if (
                    blockResult.rowCount > 0
                ) {
                    return reject(403, {
                        success: false,
                        error:
                            "You cannot interact with this user"
                    });
                }
            }


            /*
             * If replying, the parent must belong
             * to this same Reel.
             */
            let parentAuthorId = null;

            if (parentCommentId) {
                const parentResult =
                    await client.query(
                        `SELECT
                            id,
                            account_id
                         FROM reel_comments
                         WHERE id = $1
                           AND reel_id = $2
                           AND deleted_at IS NULL
                         LIMIT 1 FOR SHARE`,
                        [
                            parentCommentId,
                            reelId
                        ]
                    );

                if (
                    parentResult.rowCount !== 1 || parentResult.rows[0].account_id !== parentOwner
                ) {
                    return reject(400, {
                        success: false,
                        error:
                            "Invalid parent comment"
                    });
                }

                parentAuthorId =
                    parentResult.rows[0]
                        .account_id;

                const activeParent = await client.query(`SELECT 1 FROM accounts WHERE id=$1
                    AND status='active' AND deactivated_at IS NULL AND deletion_requested_at IS NULL
                    AND (suspended_until IS NULL OR suspended_until <= clock_timestamp())`, [parentAuthorId]);
                if (activeParent.rowCount !== 1) return reject(400, {success:false,error:'Invalid parent comment'});
                // Verified-schema only: a reply needs an identity-eligible parent in this Reel.
                if (postIdentity.IDENTITY_SCHEMA_READY) {
                    const parentIdentity = await client.query(
                        `SELECT 1 FROM reel_comments rc WHERE rc.id = $1 AND rc.reel_id = $2
                           AND ${postIdentity.policy.reelComment}`, [parentCommentId, reelId]
                    );
                    if (parentIdentity.rowCount !== 1) return reject(400, {success:false,error:'Invalid parent comment'});
                }


                /*
                 * Do not allow direct replies across
                 * a block with the parent author.
                 */
                if (
                    parentAuthorId !==
                    req.user.id
                ) {
                    const parentBlock =
                        await client.query(
                            `SELECT 1
                             FROM blocks
                             WHERE
                                 (
                                     blocker_account_id = $1
                                     AND blocked_account_id = $2
                                 )
                                 OR
                                 (
                                     blocker_account_id = $2
                                     AND blocked_account_id = $1
                                 )
                             LIMIT 1`,
                            [
                                req.user.id,
                                parentAuthorId
                            ]
                        );

                    if (
                        parentBlock.rowCount >
                        0
                    ) {
                        return reject(403, {
                            success: false,
                            error:
                                "You cannot reply to this user"
                        });
                    }
                }
            }


            /*
             * Reel ID is the anonymous context.
             */
            let anonymousAliasId = null;
            let publicAlias = null;

            if (
                req.user.accountType ===
                "anonymous"
            ) {
                const alias =
                    await getOrCreateAnonymousAlias(
                        client,
                        req.user.id,
                        reelId
                    );

                anonymousAliasId =
                    alias.id;

                publicAlias =
                    alias.publicAlias;
            }


            // Identity must be stored atomically with the Reel Comment once
            // the independently verified schema/enforcement gate is opened.
            // Do not allow unclassified new normal comments under the closed gate.
            const commentMode = postIdentity.freshActorMode(
                req.user.accountType, anonymousAliasId
            );
            if (commentMode === "normal" && !postIdentity.IDENTITY_SCHEMA_READY) {
                return reject(503, {
                    success: false,
                    error: "Reel Comment identity schema is not ready"
                });
            }
            const reelCommentIdentityWrite = postIdentity.identityInsert(
                "reelComment", commentMode
            );

            const commentResult =
                await client.query(
                    `INSERT INTO reel_comments
                        (
                            reel_id,
                            account_id,
                            anonymous_alias_id,
                            parent_comment_id,
                            content,
                            gif_provider,
                            gif_provider_id,
                            gif_url,
                            gif_preview_url${reelCommentIdentityWrite.column}
                        )
                     VALUES (
                         $1,
                         $2,
                         $3,
                         $4,
                         $5,
                         $6,
                         $7,
                         $8,
                         $9${reelCommentIdentityWrite.value}
                     )
                     RETURNING
                        id,
                        reel_id,
                        parent_comment_id,
                        content,
                        gif_provider,
                        gif_provider_id,
                        gif_url,
                        gif_preview_url,
                        created_at`,
                    [
                        reelId,
                        req.user.id,
                        anonymousAliasId,
                        parentCommentId,

                        hasText
                            ? cleanContent
                            : null,

                        hasGif
                            ? normalizedGif.provider
                            : null,

                        hasGif
                            ? normalizedGif.id
                            : null,

                        hasGif
                            ? normalizedGif.url
                            : null,

                        hasGif
                            ? normalizedGif.previewUrl
                            : null
                    ]
                );

            const comment =
                commentResult.rows[0];


            /*
             * Comment -> Reel owner.
             * Reply   -> parent comment author.
             */
            const notificationRecipientId =
                parentCommentId
                    ? parentAuthorId
                    : reelOwnerId;

            const notificationType =
                parentCommentId
                    ? "reply"
                    : "comment";

            if (
                notificationRecipientId &&
                notificationRecipientId !==
                    req.user.id
            ) {
                const notificationWrite = postIdentity.identityInsert(
                    "notification", commentMode
                );
                await client.query(
                    `INSERT INTO notifications
                        (
                            recipient_account_id,
                            actor_account_id,
                            actor_anonymous_alias_id,
                            type,
                            reel_id,
                            reel_comment_id${notificationWrite.column}
                        )
                     VALUES (
                         $1,
                         $2,
                         $3,
                         $4,
                         $5,
                         $6${notificationWrite.value}
                     )`,
                    [
                        notificationRecipientId,
                        req.user.id,
                        anonymousAliasId,
                        notificationType,
                        reelId,
                        comment.id
                    ]
                );
            }


            let author;

            if (
                req.user.accountType ===
                "anonymous"
            ) {
                author = {
                    type: "anonymous",
                    alias: publicAlias
                };

            } else {
                const profileResult =
                    await client.query(
                        `SELECT
                            username,
                            display_name,
                            avatar_url
                         FROM normal_profiles
                         WHERE account_id = $1
                         LIMIT 1`,
                        [req.user.id]
                    );

                const profile =
                    profileResult.rows[0] ||
                    {};

                author = {
                    type: "normal",
                    username:
                        profile.username ||
                        null,
                    displayName:
                        profile.display_name ||
                        null,
                    avatarUrl:
                        profile.avatar_url ||
                        null
                };
            }


            return {
                success: true,

                comment: {
                    id: comment.id,
                    reelId:
                        comment.reel_id,
                    parentCommentId:
                        comment
                            .parent_comment_id,
                    content:
                        comment.content,

                    gif:
                        publicReelCommentGif(
                            comment
                        ),

                    createdAt:
                        comment.created_at,

                    author
                }
            };
            }, {user:req.user, allowRestricted:false},request);
            return res.status(payload.replayed ? 200 : 201).json(payload);

        } catch (error) {
  if(createRequest.respondError(res,error))return;
            if (error.code === 'SOCIAL_AUTHORIZATION_DENIED') return res.status(401).json({success:false,error:'Mutation authorization is no longer valid'});
            if (error.code === 'REEL_INTERACTION_DENIED') return res.status(404).json({success:false,error:'Reel not available'});
            if (error === rejection) return res.status(rejection.status).json(rejection.body);

            logError('api.reels',
                "Create Reel comment error:",
                error
            );

            return res.status(500).json({
                success: false,
                error:
                    "Could not create Reel comment"
            });

        }
    }
);


async function requireApprovedReelForCommentRead(req, res, next) {
    const reelId = req.params.reelId;
    if (!isUuid(reelId)) {
        return res.status(400).json({ success: false, error: "Invalid Reel ID" });
    }
    try {
        const viewerId = req.user?.id || null;
        const found = await pool.query(
            authorizedReelReadSQL,
            [reelId, viewerId]
        );
        if (found.rowCount === 0) {
            res.set("Cache-Control", "no-store");
            return res.status(404).json({ success: false, error: "Reel not found" });
        }
        return next();
    } catch (error) {
        logError('api.reels',"Reel comments visibility error:", error);
        return res.status(500).json({ success: false, error: "Could not check Reel visibility" });
    }
}

/*
 * GET /api/reels/:reelId/comments
 *
 * Flat comment/reply stream.
 * parentCommentId lets the client build threads.
 */
router.get(
    "/:reelId/comments",
    optionalAuth,
    requireApprovedReelForCommentRead,
    async (req, res) => {
        const { reelId } =
            req.params;

        if (!isUuid(reelId)) {
            return res.status(400).json({
                success: false,
                error: "Invalid Reel ID"
            });
        }

        const requestedLimit =
            Number(req.query.limit || 20);

        const limit =
            Number.isInteger(
                requestedLimit
            ) &&
            requestedLimit >= 1 &&
            requestedLimit <= 50
                ? requestedLimit
                : 20;

        const cursor =
            typeof req.query.cursor ===
            "string"
                ? req.query.cursor
                : null;

        let cursorTime = null;
        let cursorId = null;

        if (cursor) {
            try {
                const decoded =
                    JSON.parse(
                        Buffer.from(
                            cursor,
                            "base64url"
                        ).toString("utf8")
                    );

                if (
                    !decoded ||
                    typeof decoded.t !==
                        "string" ||
                    typeof decoded.id !==
                        "string" ||
                    Number.isNaN(
                        Date.parse(decoded.t)
                    ) ||
                    !isUuid(decoded.id)
                ) {
                    throw new Error(
                        "Invalid cursor"
                    );
                }

                cursorTime =
                    decoded.t;

                cursorId =
                    decoded.id;

            } catch {
                return res.status(400).json({
                    success: false,
                    error:
                        "Invalid pagination cursor"
                });
            }
        }

        try {
            const result =
                await pool.query(
                    `SELECT
                        rc.id,
                        rc.reel_id,
                        rc.parent_comment_id,
                        rc.content,
                        rc.gif_provider,
                        rc.gif_provider_id,
                        rc.gif_url,
                        rc.gif_preview_url,
                        rc.created_at,

                        to_char(
                            rc.created_at
                                AT TIME ZONE 'UTC',
                            'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
                        ) AS cursor_created_at,

                        a.account_type,
                        COALESCE(np.is_private, FALSE) AS owner_is_private,

                        np.username,
                        np.display_name,
                        (
    SELECT np.avatar_url
    FROM media_assets visibility_media
    WHERE visibility_media.id = np.avatar_media_id
      AND visibility_media.owner_account_id = np.account_id
      AND visibility_media.media_type = 'image'
      AND visibility_media.purpose = 'avatar'
      AND visibility_media.status = 'ready'
      AND visibility_media.deleted_at IS NULL
      AND (visibility_media.storage_provider IN ('local', 'r2') AND visibility_media.public_delivery_status = 'approved' AND visibility_media.public_delivery_approved_at IS NOT NULL)
) AS avatar_url,

                        aa.public_alias,
                        rc.anonymous_alias_id,
                        ${postIdentity.policy.reelCommentMode} AS identity_mode,
                        (aa.account_id = rc.account_id AND aa.context_id = rc.reel_id)
                            AS alias_context_valid

                     FROM reel_comments rc

                     JOIN accounts a
                       ON a.id =
                          rc.account_id

                     LEFT JOIN normal_profiles np
                       ON np.account_id =
                          rc.account_id

                     LEFT JOIN anonymous_aliases aa
                       ON aa.id =
                          rc.anonymous_alias_id

                     WHERE rc.reel_id = $1
                       AND rc.deleted_at IS NULL
                       AND EXISTS (${authorizedReelReadSQL})
                       -- Q5G4S: quarantine invalid/unclassified identities before LIMIT.
                       -- The JS author allowlist remains defense-in-depth.
                       AND ${postIdentity.policy.reelCommentReader}

                       AND (
                           $2::uuid IS NULL
                           OR NOT EXISTS (
                               SELECT 1
                               FROM blocks b
                               WHERE
                                   (
                                       b.blocker_account_id = $2
                                       AND b.blocked_account_id =
                                           rc.account_id
                                   )
                                   OR
                                   (
                                       b.blocker_account_id =
                                           rc.account_id
                                       AND b.blocked_account_id = $2
                                   )
                           )
                       )

                       AND (
                           $3::timestamptz
                               IS NULL
                           OR
                           (
                               rc.created_at,
                               rc.id
                           ) >
                           (
                               $3::timestamptz,
                               $4::uuid
                           )
                       )

                     ORDER BY
                         rc.created_at ASC,
                         rc.id ASC

                     LIMIT $5`,
                    [
                        reelId,
                        req.user
                            ? req.user.id
                            : null,
                        cursorTime,
                        cursorId,
                        limit + 1
                    ]
                );

            const hasMore =
                result.rows.length > limit;

            const pageRows =
                hasMore
                    ? result.rows.slice(
                        0,
                        limit
                    )
                    : result.rows;

            const comments =
                pageRows.filter(comment => (comment.identity_mode === "normal" || comment.alias_context_valid === true) && postIdentity.publicAuthor(comment) !== null).map(comment => ({
                    id: comment.id,

                    reelId:
                        comment.reel_id,

                    parentCommentId:
                        comment
                            .parent_comment_id,

                    content:
                        comment.content,

                    gif:
                        publicReelCommentGif(
                            comment
                        ),

                    createdAt:
                        comment.created_at,

                    author: postIdentity.publicAuthor(comment)
                }));

            const lastRow =
                pageRows.length > 0
                    ? pageRows[
                        pageRows.length - 1
                    ]
                    : null;

            const nextCursor =
                hasMore && lastRow
                    ? Buffer.from(
                        JSON.stringify({
                            t:
                                lastRow
                                    .cursor_created_at,
                            id:
                                lastRow.id
                        })
                    ).toString(
                        "base64url"
                    )
                    : null;

            return res.json({
                success: true,
                comments,

                pagination: {
                    hasMore,
                    nextCursor
                }
            });

        } catch (error) {
            logError('api.reels',
                "Get Reel comments error:",
                error
            );

            return res.status(500).json({
                success: false,
                error:
                    "Could not load Reel comments"
            });
        }
    }
);


/*
 * PATCH /api/reels/comments/:commentId
 */
router.patch(
    "/comments/:commentId",
    requireAuth,
    requireUnrestricted,
    async (req, res) => {
        const { commentId } =
            req.params;

        const { content } =
            req.body;

        if (!isUuid(commentId)) {
            return res.status(400).json({
                success: false,
                error:
                    "Invalid comment ID"
            });
        }

        if (
            typeof content !== "string" ||
            !content.trim()
        ) {
            return res.status(400).json({
                success: false,
                error:
                    "Comment content cannot be empty"
            });
        }

        if (
            content.trim().length > 3000
        ) {
            return res.status(400).json({
                success: false,
                error:
                    "Comment cannot exceed 3000 characters"
            });
        }

        let rejection;
        const reject = (status, body) => { rejection = Object.assign(new Error('Comment edit denied'), {status, body}); throw rejection; };
        try {
            const discovered = await pool.query(`SELECT rc.reel_id, r.account_id
                FROM reel_comments rc JOIN reels r ON r.id = rc.reel_id
                WHERE rc.id = $1 AND rc.account_id = $2 AND rc.deleted_at IS NULL`, [commentId, req.user.id]);
            if (discovered.rowCount !== 1) return res.status(404).json({success:false,error:'Comment not found or you do not own it'});
            const parent = discovered.rows[0];
            const response = await accountWriterTransaction(pool, [req.user.id, parent.account_id], async client => {
            await lockReelInteraction(client, {user:req.user,params:{reelId:parent.reel_id},reelMutationOwner:parent.account_id});
            const existing =
                await client.query(
                    `SELECT
                        id,
                        gif_provider, reel_id
                     FROM reel_comments
                     WHERE id = $1
                       AND account_id = $2
                       AND deleted_at IS NULL
                     LIMIT 1 FOR UPDATE`,
                    [
                        commentId,
                        req.user.id
                    ]
                );

            if (
                existing.rowCount !== 1 || existing.rows[0].reel_id !== parent.reel_id
            ) {
                reject(404, {
                    success: false,
                    error:
                        "Comment not found or you do not own it"
                });
            }

            if (
                existing.rows[0]
                    .gif_provider
            ) {
                reject(409, {
                    success: false,
                    error:
                        "GIF comments cannot be edited"
                });
            }


            const result =
                await client.query(
                    `UPDATE reel_comments
                     SET content = $1
                     WHERE id = $2
                       AND account_id = $3
                       AND deleted_at IS NULL
                       AND gif_provider IS NULL
                     RETURNING
                        id,
                        reel_id,
                        parent_comment_id,
                        content,
                        gif_provider,
                        gif_provider_id,
                        gif_url,
                        gif_preview_url,
                        created_at`,
                    [
                        content.trim(),
                        commentId,
                        req.user.id
                    ]
                );

            if (result.rowCount === 0) {
                reject(404, {
                    success: false,
                    error: "Comment not found or you do not own it"
                });
            }

            const comment =
                result.rows[0];

            return {
                success: true,

                comment: {
                    id: comment.id,

                    reelId:
                        comment.reel_id,

                    parentCommentId:
                        comment
                            .parent_comment_id,

                    content:
                        comment.content,

                    gif:
                        publicReelCommentGif(
                            comment
                        ),

                    createdAt:
                        comment.created_at
                }
            };
            }, {user:req.user});
            return res.json(response);

        } catch (error) {
            if (error === rejection) return res.status(error.status).json(error.body);
            if (error.code === 'SOCIAL_AUTHORIZATION_DENIED') return res.status(401).json({success:false,error:'Authorization expired'});
            if (error.code === 'REEL_INTERACTION_DENIED') return res.status(404).json({success:false,error:'Reel not available'});
            logError('api.reels',
                "Edit Reel comment error:",
                error
            );

            return res.status(500).json({
                success: false,
                error:
                    "Could not edit Reel comment"
            });
        }
    }
);


/*
 * DELETE /api/reels/comments/:commentId
 */
router.delete(
    "/comments/:commentId",
    requireAuth,
    async (req, res) => {
        const { commentId } =
            req.params;

        if (!isUuid(commentId)) {
            return res.status(400).json({
                success: false,
                error:
                    "Invalid comment ID"
            });
        }

        let rejection;
        const reject = (status, body) => {
            rejection = Object.assign(new Error(body.error), { status, body });
            throw rejection;
        };
        try {
            const payload = await accountWriterTransaction(pool, [req.user.id], async (client) => {

            const result =
                await client.query(
                    `UPDATE reel_comments
                     SET deleted_at = NOW()
                     WHERE id = $1
                       AND account_id = $2
                       AND deleted_at IS NULL
                     RETURNING id`,
                    [
                        commentId,
                        req.user.id
                    ]
                );

            if (
                result.rowCount === 0
            ) {
                return reject(404, {
                    success: false,
                    error:
                        "Comment not found or you do not own it"
                });
            }

            await client.query(
                `DELETE FROM notifications
                 WHERE reel_comment_id = $1`,
                [commentId]
            );

            return {
                success: true,
                deleted: true
            };
            }, {user:req.user, allowRestricted:true});
            return res.json(payload);

        } catch (error) {
            if (error.code === 'SOCIAL_AUTHORIZATION_DENIED') return res.status(401).json({success:false,error:'Mutation authorization is no longer valid'});
            if (error.code === 'REEL_INTERACTION_DENIED') return res.status(404).json({success:false,error:'Reel not available'});
            if (error === rejection) return res.status(rejection.status).json(rejection.body);

            logError('api.reels',
                "Delete Reel comment error:",
                error
            );

            return res.status(500).json({
                success: false,
                error:
                    "Could not delete Reel comment"
            });

        }
    }
);


/*
 * GET /api/reels
 *
 * Public Reel feed with stable cursor pagination.
 */
router.get(
    "/",
    optionalAuth,
    async (req, res) => {
        let order;
        try { order = feedOrder(req.query.order); } catch {
            return res.status(400).json({ success: false, error: "Invalid feed order" });
        }
        const requestedLimit =
            Number(req.query.limit || 20);

        const limit =
            Number.isInteger(requestedLimit) &&
            requestedLimit >= 1 &&
            requestedLimit <= 50
                ? requestedLimit
                : 20;

        const cursor =
            typeof req.query.cursor === "string"
                ? req.query.cursor
                : null;

        let cursorTime = null;
        let cursorId = null;

        if (cursor) {
            try {
                const decoded =
                    JSON.parse(
                        Buffer.from(
                            cursor,
                            "base64url"
                        ).toString("utf8")
                    );

                if (
                    !decoded ||
                    typeof decoded.t !== "string" ||
                    typeof decoded.id !== "string" ||
                    Number.isNaN(
                        Date.parse(decoded.t)
                    ) ||
                    !isUuid(decoded.id) ||
                    (decoded.order === undefined ? "recent" : decoded.order) !== order
                ) {
                    throw new Error(
                        "Invalid cursor"
                    );
                }

                cursorTime = decoded.t;
                cursorId = decoded.id;

            } catch {
                return res.status(400).json({
                    success: false,
                    error:
                        "Invalid pagination cursor"
                });
            }
        }

        try {
            const result =
                await pool.query(
                    `SELECT
                        r.id,
                        r.caption,
                        r.duration_ms,
                        r.width,
                        r.height,
                        r.video_media_id,
                        r.thumbnail_media_id,
                        r.created_at,

                        to_char(
                            r.created_at AT TIME ZONE 'UTC',
                            'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
                        ) AS cursor_created_at,

                        r.account_id,
                        r.anonymous_alias_id,
                        aa.account_id AS alias_account_id,
                        aa.context_id AS alias_context_id,
                        a.account_type,
                        ${order === "recommended" ? `EXISTS (SELECT 1 FROM follows ranking_follow
                            WHERE ranking_follow.follower_account_id = $1::uuid
                              AND ranking_follow.followed_account_id = r.account_id)` : "FALSE"} AS is_followed,
                        COALESCE(np.is_private, FALSE) AS owner_is_private,

                        np.username,
                        np.display_name,
                        (
    SELECT np.avatar_url
    FROM media_assets visibility_media
    WHERE visibility_media.id = np.avatar_media_id
      AND visibility_media.owner_account_id = np.account_id
      AND visibility_media.media_type = 'image'
      AND visibility_media.purpose = 'avatar'
      AND visibility_media.status = 'ready'
      AND visibility_media.deleted_at IS NULL
      AND (visibility_media.storage_provider IN ('local', 'r2') AND visibility_media.public_delivery_status = 'approved' AND visibility_media.public_delivery_approved_at IS NOT NULL)
) AS avatar_url,

                        aa.public_alias,

                        video.object_key
                            AS video_object_key,
                        video.storage_provider AS video_storage_provider,
                        video.mime_type
                            AS video_mime_type,
                        video.size_bytes
                            AS video_size_bytes,

                        thumb.object_key
                            AS thumbnail_object_key,
                        thumb.storage_provider AS thumbnail_storage_provider,
                        thumb.mime_type
                            AS thumbnail_mime_type,
                        thumb.size_bytes
                            AS thumbnail_size_bytes,

                        (
                            SELECT COUNT(*)::int
                            FROM reel_reactions rr
                            WHERE rr.reel_id = r.id
                              AND rr.reaction = 'like'
                        ) AS likes,

                        (
                            SELECT COUNT(*)::int
                            FROM reel_reactions rr
                            WHERE rr.reel_id = r.id
                              AND rr.reaction = 'dislike'
                        ) AS dislikes,

                        (
                            SELECT COUNT(*)::int
                            FROM reel_comments rc
                            WHERE rc.reel_id = r.id
                              AND rc.deleted_at IS NULL
                        ) AS comment_count,

                        (
                            SELECT rr.reaction
                            FROM reel_reactions rr
                            WHERE rr.reel_id = r.id
                              AND rr.account_id = $1
                            LIMIT 1
                        ) AS my_reaction,

                        EXISTS (
                            SELECT 1
                            FROM saved_reels sr
                            WHERE sr.reel_id = r.id
                              AND sr.account_id = $1
                        ) AS is_saved

                     FROM reels r

                     JOIN accounts a
                       ON a.id = r.account_id

                     LEFT JOIN normal_profiles np
                       ON np.account_id =
                          r.account_id

                     LEFT JOIN anonymous_aliases aa
                       ON aa.id =
                          r.anonymous_alias_id
                      AND aa.account_id = r.account_id
                      AND aa.context_id = r.id

                     JOIN media_assets video
                       ON video.id =
                          r.video_media_id
                      AND video.status = 'ready'
                       AND video.storage_provider IN ('local', 'r2') AND video.public_delivery_status = 'approved' AND video.public_delivery_approved_at IS NOT NULL
                      AND video.deleted_at IS NULL

                     JOIN media_assets thumb
                       ON thumb.id =
                          r.thumbnail_media_id
                      AND thumb.status = 'ready'
                       AND thumb.storage_provider IN ('local', 'r2') AND thumb.public_delivery_status = 'approved' AND thumb.public_delivery_approved_at IS NOT NULL
                      AND thumb.deleted_at IS NULL

                     WHERE a.status = 'active'
                       AND (a.suspended_until IS NULL
                            OR a.suspended_until <= NOW())
                       AND r.deleted_at IS NULL
                       AND ${eligibleReelSQL}

                       AND (
                           COALESCE(np.is_private, FALSE) = FALSE
                           OR r.account_id = $1::uuid
                           OR EXISTS (
                               SELECT 1 FROM follows f
                               WHERE f.follower_account_id = $1::uuid
                                 AND f.followed_account_id = r.account_id
                           )
                       )

                       AND (
                           $1::uuid IS NULL
                           OR NOT EXISTS (
                               SELECT 1
                               FROM blocks b
                               WHERE
                                   (
                                       b.blocker_account_id = $1
                                       AND b.blocked_account_id =
                                           r.account_id
                                   )
                                   OR
                                   (
                                       b.blocker_account_id =
                                           r.account_id
                                       AND b.blocked_account_id = $1
                                   )
                           )
                       )

                       AND (
                           $2::timestamptz IS NULL
                           OR
                           (r.created_at, r.id) <
                           (
                               $2::timestamptz,
                               $3::uuid
                           )
                       )

                     ORDER BY
                         r.created_at DESC,
                         r.id DESC

                     LIMIT $4`,
                    [
                        req.user
                            ? req.user.id
                            : null,
                        cursorTime,
                        cursorId,
                        limit + 1
                    ]
                );

            const hasMore =
                result.rows.length > limit;

            const pageRows =
                hasMore
                    ? result.rows.slice(
                        0,
                        limit
                    )
                    : result.rows;

            const eligibleRows = pageRows.filter(row => publicReelAuthor(row) !== null);
            const reels = (order === "recommended" ? rankFeedPage(eligibleRows) : eligibleRows).map(publicReel);

            const lastRow =
                pageRows.length > 0
                    ? pageRows[
                        pageRows.length - 1
                    ]
                    : null;

            const nextCursor =
                hasMore && lastRow
                    ? Buffer.from(
                        JSON.stringify({
                            t:
                                lastRow
                                    .cursor_created_at,
                            id: lastRow.id,
                            ...(order === "recommended" ? { order } : {})
                        })
                    ).toString("base64url")
                    : null;

            return res.json({
                success: true,
                order,
                reels,
                pagination: {
                    hasMore,
                    nextCursor
                }
            });

        } catch (error) {
            logError('api.reels',
                "Reels feed error:",
                error
            );

            return res.status(500).json({
                success: false,
                error:
                    "Could not load Reels"
            });
        }
    }
);


/*
 * GET /api/reels/:reelId
 *
 * Returns one public Reel.
 */
router.get(
    "/:reelId",
    optionalAuth,
    async (req, res) => {
        const { reelId } =
            req.params;

        if (!isUuid(reelId)) {
            return res.status(400).json({
                success: false,
                error: "Invalid Reel ID"
            });
        }

        try {
            const result =
                await pool.query(
                    `SELECT
                        r.id,
                        r.caption,
                        r.duration_ms,
                        r.width,
                        r.height,
                        r.video_media_id,
                        r.thumbnail_media_id,
                        r.created_at,

                        r.account_id,
                        r.anonymous_alias_id,
                        aa.account_id AS alias_account_id,
                        aa.context_id AS alias_context_id,
                        a.account_type,
                        COALESCE(np.is_private, FALSE) AS owner_is_private,

                        np.username,
                        np.display_name,
                        (
    SELECT np.avatar_url
    FROM media_assets visibility_media
    WHERE visibility_media.id = np.avatar_media_id
      AND visibility_media.owner_account_id = np.account_id
      AND visibility_media.media_type = 'image'
      AND visibility_media.purpose = 'avatar'
      AND visibility_media.status = 'ready'
      AND visibility_media.deleted_at IS NULL
      AND (visibility_media.storage_provider IN ('local', 'r2') AND visibility_media.public_delivery_status = 'approved' AND visibility_media.public_delivery_approved_at IS NOT NULL)
) AS avatar_url,

                        aa.public_alias,

                        video.object_key
                            AS video_object_key,
                        video.storage_provider AS video_storage_provider,
                        video.mime_type
                            AS video_mime_type,
                        video.size_bytes
                            AS video_size_bytes,

                        thumb.object_key
                            AS thumbnail_object_key,
                        thumb.storage_provider AS thumbnail_storage_provider,
                        thumb.mime_type
                            AS thumbnail_mime_type,
                        thumb.size_bytes
                            AS thumbnail_size_bytes,

                        (
                            SELECT COUNT(*)::int
                            FROM reel_reactions rr
                            WHERE rr.reel_id = r.id
                              AND rr.reaction = 'like'
                        ) AS likes,

                        (
                            SELECT COUNT(*)::int
                            FROM reel_reactions rr
                            WHERE rr.reel_id = r.id
                              AND rr.reaction = 'dislike'
                        ) AS dislikes,

                        (
                            SELECT COUNT(*)::int
                            FROM reel_comments rc
                            WHERE rc.reel_id = r.id
                              AND rc.deleted_at IS NULL
                        ) AS comment_count,

                        (
                            SELECT rr.reaction
                            FROM reel_reactions rr
                            WHERE rr.reel_id = r.id
                              AND rr.account_id = $2
                            LIMIT 1
                        ) AS my_reaction,

                        EXISTS (
                            SELECT 1
                            FROM saved_reels sr
                            WHERE sr.reel_id = r.id
                              AND sr.account_id = $2
                        ) AS is_saved

                     FROM reels r

                     JOIN accounts a
                       ON a.id =
                          r.account_id

                     LEFT JOIN normal_profiles np
                       ON np.account_id =
                          r.account_id

                     LEFT JOIN anonymous_aliases aa
                       ON aa.id =
                          r.anonymous_alias_id
                      AND aa.account_id = r.account_id
                      AND aa.context_id = r.id

                     JOIN media_assets video
                       ON video.id =
                          r.video_media_id
                      AND video.status = 'ready'
                       AND video.storage_provider IN ('local', 'r2') AND video.public_delivery_status = 'approved' AND video.public_delivery_approved_at IS NOT NULL
                      AND video.deleted_at IS NULL

                     JOIN media_assets thumb
                       ON thumb.id =
                          r.thumbnail_media_id
                      AND thumb.status = 'ready'
                       AND thumb.storage_provider IN ('local', 'r2') AND thumb.public_delivery_status = 'approved' AND thumb.public_delivery_approved_at IS NOT NULL
                      AND thumb.deleted_at IS NULL

                     WHERE r.id = $1
                       AND a.status = 'active'
                       AND (a.suspended_until IS NULL
                            OR a.suspended_until <= NOW())
                       AND r.deleted_at IS NULL
                       AND ${eligibleReelSQL}

                       AND (
                           COALESCE(np.is_private, FALSE) = FALSE
                           OR r.account_id = $2::uuid
                           OR EXISTS (
                               SELECT 1 FROM follows f
                               WHERE f.follower_account_id = $2::uuid
                                 AND f.followed_account_id = r.account_id
                           )
                       )

                       AND (
                           $2::uuid IS NULL
                           OR NOT EXISTS (
                               SELECT 1
                               FROM blocks b
                               WHERE
                                   (
                                       b.blocker_account_id = $2
                                       AND b.blocked_account_id =
                                           r.account_id
                                   )
                                   OR
                                   (
                                       b.blocker_account_id =
                                           r.account_id
                                       AND b.blocked_account_id = $2
                                   )
                           )
                       )

                     LIMIT 1`,
                    [
                        reelId,
                        req.user
                            ? req.user.id
                            : null
                    ]
                );

            if (result.rowCount === 0 || !publicReelAuthor(result.rows[0])) {
                return res.status(404).json({
                    success: false,
                    error: "Reel not found"
                });
            }

            return res.json({
                success: true,
                reel:
                    publicReel(
                        result.rows[0]
                    )
            });

        } catch (error) {
            logError('api.reels',
                "Get Reel error:",
                error
            );

            return res.status(500).json({
                success: false,
                error:
                    "Could not load Reel"
            });
        }
    }
);


/*
 * POST /api/reels/upload
 *
 * multipart/form-data:
 *   video   -> required file
 *   caption -> optional text
 */
router.post(
    "/upload",
    requireAuth,
    requireUnrestricted,
    acquireReelProcessor,
    limitReelUploadAndReleaseOnDenial,
    reelUpload.single("video"),
    async (req, res) => {
        let inputPath = req.file?.path || null;
        let downloadedMusicPath = null;
        let musicSelection = null;

        const reelId = crypto.randomUUID();
        const videoMediaId = crypto.randomUUID();
        const thumbnailMediaId = crypto.randomUUID();

        const videoFilename =
            `${videoMediaId}.mp4`;

        const thumbnailFilename =
            `${thumbnailMediaId}.webp`;

        const videoObjectKey =
            `reels/videos/${videoFilename}`;

        const thumbnailObjectKey =
            `reels/thumbnails/${thumbnailFilename}`;

        const videoOutputPath =
            path.join(VIDEO_DIR, videoFilename);

        const thumbnailOutputPath =
            path.join(
                THUMBNAIL_DIR,
                thumbnailFilename
            );

        const cloudFirst = require("../services/r2Rollout").shouldUseR2(req.user?.id, req.user?.accountType);
        let cloudUploadStarted = false;
        let signedCutoverAttempted = false;
        let filesCommitted = false;
        let localOutcomeUncertain = false;

        try {
            if (!req.file) {
                return res.status(400).json({
                    success: false,
                    error: "Reel video is required"
                });
            }

            const rawCaption =
                req.body.caption === undefined
                    ? null
                    : req.body.caption;

            if (
                rawCaption !== null &&
                typeof rawCaption !== "string"
            ) {
                return res.status(400).json({
                    success: false,
                    error: "Invalid caption"
                });
            }

            const caption =
                rawCaption === null
                    ? null
                    : rawCaption.trim();

            if (
                caption !== null &&
                caption.length > 2200
            ) {
                return res.status(400).json({
                    success: false,
                    error:
                        "Reel caption cannot exceed 2200 characters"
                });
            }

            let inputProbe;

            try {
                inputProbe =
                    await probeVideo(inputPath);
            } catch {
                return res.status(400).json({
                    success: false,
                    error: "Uploaded file is not a valid video"
                });
            }

            /*
             * Longer videos are accepted automatically.
             * Basubasa uses the first 60 seconds.
             */
            const processedDurationSeconds =
                Math.min(
                    inputProbe.duration,
                    MAX_DURATION_SECONDS
                );

            const requestedMusic = parseReelMusicSelection(
                req.body,
                Math.round(processedDurationSeconds * 1000),
                process.env.BASUBASA_MUSIC_ENABLED === '1' &&
                process.env.BASUBASA_REEL_MUSIC_ENABLED === '1'
            );
            if (requestedMusic.error) {
                return res.status(400).json({ success: false, error: requestedMusic.error });
            }
            musicSelection = requestedMusic.selection;
            let musicOptions = null;
            if (musicSelection) {
                const licensedTrack = await lookupLicensedTrack(pool, musicSelection);
                if (!licensedTrack) {
                    return res.status(400).json({ success: false, error: 'Track not available for this clip' });
                }
                downloadedMusicPath = path.join(TEMP_DIR, `${crypto.randomUUID()}.music`);
                await downloadPrivateTrack(licensedTrack, downloadedMusicPath, musicSelection);
                musicOptions = {
                    selection: musicSelection,
                    path: downloadedMusicPath,
                    hasOriginalAudio: inputProbe.hasAudio
                };
            }

            let videoBitrateKbps =
                calculateVideoBitrateKbps(
                    processedDurationSeconds
                );

            await transcodeReel(
                inputPath,
                videoOutputPath,
                processedDurationSeconds,
                videoBitrateKbps,
                musicOptions
            );

            const outputProbe =
                await probeVideo(videoOutputPath);

            if (
                outputProbe.duration >
                MAX_DURATION_SECONDS + 0.25
            ) {
                throw new Error(
                    "TRANSCODE_DURATION_INVALID"
                );
            }

            let videoStats =
                await fs.stat(videoOutputPath);

            /*
             * Normally the calculated bitrate already keeps the Reel
             * below 50 MB. If the MP4 still overshoots, automatically
             * re-encode once at a lower bitrate.
             */
            if (
                videoStats.size >=
                ABSOLUTE_OUTPUT_BYTES
            ) {
                const reductionRatio =
                    TARGET_OUTPUT_BYTES /
                    videoStats.size;

                videoBitrateKbps =
                    Math.max(
                        MIN_VIDEO_BITRATE_KBPS,
                        Math.floor(
                            videoBitrateKbps *
                            reductionRatio *
                            0.95
                        )
                    );

                await transcodeReel(
                    inputPath,
                    videoOutputPath,
                    processedDurationSeconds,
                    videoBitrateKbps,
                    musicOptions
                );

                videoStats =
                    await fs.stat(videoOutputPath);
            }

            if (
                videoStats.size >=
                ABSOLUTE_OUTPUT_BYTES
            ) {
                throw new Error(
                    "REEL_OUTPUT_TOO_LARGE"
                );
            }

            await createThumbnail(
                videoOutputPath,
                thumbnailOutputPath,
                outputProbe.duration
            );

            const thumbnailStats =
                await fs.stat(thumbnailOutputPath);

            const durationMs =
                Math.max(
                    1,
                    Math.min(
                        60000,
                        Math.round(
                            outputProbe.duration * 1000
                        )
                    )
                );

            // REVIEW-ONLY alternate pair writer. The source release latch is
            // closed, so no environment variable can enter this branch.
            // Do not install the R2 journal commit guard or enable this branch
            // until every writer, object identity and DB privilege is accepted.
            if (cloudFirst && attestedReelRoute.isEnabledFor({
                cloudFirst, accountId: req.user.id, accountType: req.user.accountType
            })) {
                // Re-probe AFTER any oversize re-encode. The old outputProbe
                // may describe bytes that have since been replaced.
                const finalVideoProbe = await probeVideo(videoOutputPath);
                const finalDurationMs = Math.max(1, Math.min(60000,
                    Math.round(finalVideoProbe.duration * 1000)));
                const finalVideoStats = await fs.stat(videoOutputPath);
                const finalThumbnailProbe = await probeThumbnail(thumbnailOutputPath);
                // The new signed worker commits media, Reel, alias, rights and
                // BOTH journal rows inside the restricted SQL function. HTTP
                // code must not supply privileged SQL callbacks any longer.
                const videoWorker = requireSignedVideoWorker(req);
                signedCutoverAttempted = true;
                cloudUploadStarted = true;
                const attached = await videoWorker.attachReel({
                    principal: {id:req.user.id,accountType:req.user.accountType,
                        sessionId:req.user.sessionId,authVersion:req.user.authVersion},
                    reelId, videoMediaId, thumbnailMediaId,
                    videoOutputPath, thumbnailOutputPath,
                    videoSizeBytes: finalVideoStats.size,
                    thumbnailSizeBytes: thumbnailStats.size,
                    videoProbe: finalVideoProbe,
                    thumbnailProbe: finalThumbnailProbe,
                    durationMs: finalDurationMs,
                    caption: caption || '',
                    musicSelection
                });
                if (attached.reelId !== reelId ||
                    attached.video?.id !== videoMediaId ||
                    attached.thumbnail?.id !== thumbnailMediaId ||
                    attached.deliveryApproved !== false) {
                    throw new Error('Signed Reel result identity mismatch');
                }
                filesCommitted = true; // atomic SQL already committed; never reconcile or delete on readback failure
                // Read-only presentation after the atomic commit. The alias
                // is never allocated in the HTTP route.
                const reelRead=await pool.query(
                  `SELECT created_at FROM public.reels WHERE id=$1 AND account_id=$2`,
                  [reelId,req.user.id]);
                if(reelRead.rowCount!==1 || !reelRead.rows?.[0]?.created_at)
                    throw new Error('Signed Reel readback unavailable');
                let reviewPublicAlias = null;
                let reviewIsPrivate = false;
                if (req.user.accountType === 'anonymous') {
                    const aliasRead = await pool.query(
                      `SELECT public_alias FROM public.anonymous_aliases
                       WHERE id=$1 AND account_id=$2 AND context_id=$3`,
                      [attached.anonymousAliasId,req.user.id,reelId]);
                    if (aliasRead.rowCount !== 1 ||
                        !/^anon_[a-f0-9]{8}$/.test(aliasRead.rows?.[0]?.public_alias || '')) {
                        throw new Error('Signed anonymous alias readback unavailable');
                    }
                    reviewPublicAlias = aliasRead.rows[0].public_alias;
                } else {
                    const privacyRead=await pool.query(
                      `SELECT is_private FROM public.normal_profiles WHERE account_id=$1`,
                      [req.user.id]);
                    if(privacyRead.rowCount!==1) throw new Error('Reel privacy readback unavailable');
                    reviewIsPrivate=privacyRead.rows[0].is_private===true;
                }
                // Read-only presentation follows the committed signed transaction.
                return res.status(201).json({
                    success:true,
                    reel:{
                        id:reelId,caption:caption || null,
                        durationMs:finalDurationMs,
                        width:finalVideoProbe.width,height:finalVideoProbe.height,
                        aspectRatio: '9:16',reviewStatus:'pending',
                        music:musicSelection ? {
                            trackId:musicSelection.trackId,clipStartMs:musicSelection.startMs,
                            clipDurationMs:musicSelection.durationMs
                        } : null,
                        video:{...reelMediaFields({id:videoMediaId,storageProvider:'r2',objectKey:videoObjectKey},reviewIsPrivate),mimeType:'video/mp4'},
                        thumbnail:{...reelMediaFields({id:thumbnailMediaId,storageProvider:'r2',objectKey:thumbnailObjectKey},reviewIsPrivate),mimeType:'image/webp'},
                        author:req.user.accountType==='anonymous'
                            ? {type:'anonymous',alias:reviewPublicAlias}
                            : {type:'normal'},
                        createdAt:reelRead.rows[0].created_at
                    }
                });
            }

            if (cloudFirst) {
                cloudUploadStarted = true;
                await uploadVerified({
                    kind: "reels",
                    key: videoObjectKey,
                    filePath: videoOutputPath,
                    contentType: "video/mp4"
                });
                await uploadVerified({
                    kind: "reels",
                    key: thumbnailObjectKey,
                    filePath: thumbnailOutputPath,
                    contentType: "image/webp"
                });
            }

            const client =
                await pool.connect();
            let began = false, commitAttempted = false, committed = false;
            let discard, originalError;

            try {
                await client.query("BEGIN");
                began = true;

                let anonymousAliasId = null;
                let publicAlias = null;

                if (
                    req.user.accountType ===
                    "anonymous"
                ) {
                    const alias =
                        await getOrCreateAnonymousAlias(
                            client,
                            req.user.id,
                            reelId
                        );

                    anonymousAliasId = alias.id;
                    publicAlias =
                        alias.publicAlias;
                }

                await client.query(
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
                        $5,
                        $3,
                        'video',
                        'reel',
                        'video/mp4',
                        $4,
                        720,
                        1280,
                        'ready'
                    )`,
                    [
                        videoMediaId,
                        req.user.id,
                        videoObjectKey,
                        videoStats.size,
                        cloudFirst ? "r2" : "local"
                    ]
                );

                await client.query(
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
                        $5,
                        $3,
                        'image',
                        'reel',
                        'image/webp',
                        $4,
                        360,
                        640,
                        'ready'
                    )`,
                    [
                        thumbnailMediaId,
                        req.user.id,
                        thumbnailObjectKey,
                        thumbnailStats.size,
                        cloudFirst ? "r2" : "local"
                    ]
                );

                const reelResult =
                    await client.query(
                        `INSERT INTO reels (
                            id,
                            account_id,
                            anonymous_alias_id,
                            video_media_id,
                            thumbnail_media_id,
                            caption,
                            duration_ms,
                            width,
                            height
                        )
                        VALUES (
                            $1,$2,$3,$4,$5,$6,$7,720,1280
                        )
                        RETURNING
                            id,
                            caption,
                            duration_ms,
                            width,
                            height,
                            created_at`,
                        [
                            reelId,
                            req.user.id,
                            anonymousAliasId,
                            videoMediaId,
                            thumbnailMediaId,
                            caption || null,
                            durationMs
                        ]
                    );

                if (musicSelection) {
                    // FOR SHARE serializes this check against licensing revocations.
                    const approved = await lookupLicensedTrack(client, musicSelection, true);
                    if (!approved) throw new Error('Music license changed during upload');
                    await client.query(
                        `INSERT INTO public.basubasa_reel_music_uses
                          (reel_id, account_id, track_id, clip_start_ms,
                           clip_duration_ms, license_snapshot_ref, state, mixed_at)
                         VALUES ($1,$2,$3,$4,$5,$6,'mixed',clock_timestamp())`,
                        [reelId, req.user.id, musicSelection.trackId, musicSelection.startMs,
                         musicSelection.durationMs, approved.rights_evidence_ref]
                    );
                }

                const ownerPrivacy = req.user.accountType === "normal"
                    ? await client.query(
                        "SELECT is_private FROM normal_profiles WHERE account_id = $1",
                        [req.user.id]
                    )
                    : null;
                const newReelIsPrivate = ownerPrivacy?.rows[0]?.is_private === true;

                commitAttempted = true;
                localOutcomeUncertain = !cloudFirst;
                await client.query("COMMIT");
                committed = true;
                filesCommitted = true;
                localOutcomeUncertain = false;

                if (!cloudFirst) await Promise.all([
                    mirrorUploadedMedia({
                        kind: "reels",
                        key: videoObjectKey,
                        filePath: videoOutputPath,
                        contentType: "video/mp4"
                    }),
                    mirrorUploadedMedia({
                        kind: "reels",
                        key: thumbnailObjectKey,
                        filePath: thumbnailOutputPath,
                        contentType: "image/webp"
                    })
                ]);

                const reel =
                    reelResult.rows[0];

                return res.status(201).json({
                    success: true,

                    reel: {
                        id: reel.id,
                        caption: reel.caption,

                        durationMs:
                            reel.duration_ms,

                        width: reel.width,
                        height: reel.height,
                        aspectRatio: "9:16",
                        reviewStatus: cloudFirst ? "pending" : null,
                        music: musicSelection ? {
                            trackId: musicSelection.trackId,
                            clipStartMs: musicSelection.startMs,
                            clipDurationMs: musicSelection.durationMs
                        } : null,

                        video: {
                            ...reelMediaFields({
                                id: videoMediaId,
                                storageProvider: cloudFirst ? "r2" : "local",
                                objectKey: videoObjectKey
                            }, newReelIsPrivate),

                            mimeType:
                                "video/mp4"
                        },

                        thumbnail: {
                            ...reelMediaFields({
                                id: thumbnailMediaId,
                                storageProvider: cloudFirst ? "r2" : "local",
                                objectKey: thumbnailObjectKey
                            }, newReelIsPrivate),

                            mimeType:
                                "image/webp"
                        },

                        author:
                            req.user.accountType ===
                            "anonymous"
                                ? {
                                    type:
                                        "anonymous",
                                    alias:
                                        publicAlias
                                }
                                : {
                                    type:
                                        "normal"
                                },

                        createdAt:
                            reel.created_at
                    }
                });

            } catch (error) {
                originalError = error;
                if (!began || (commitAttempted && !committed)) discard = error;
                if (began && !commitAttempted) {
                    try { await client.query("ROLLBACK"); }
                    catch (rollbackError) {
                        discard = rollbackError;
                        localOutcomeUncertain = !cloudFirst;
                    }
                }
                throw error;
            } finally {
                try { client.release(discard); }
                catch (releaseError) { if (!originalError) throw releaseError; }
            }

        } catch (error) {
            if (!cloudFirst && (localOutcomeUncertain || filesCommitted)) {
                res.set('Cache-Control', 'no-store');
                return res.status(409).json({success:false,
                    code:'MEDIA_UPLOAD_RECONCILIATION_REQUIRED',
                    error:'Upload outcome needs review; do not retry automatically'});
            }
            if (error?.code === "R2_UPLOAD_RECONCILIATION_REQUIRED" ||
                (cloudFirst && cloudUploadStarted && !filesCommitted)) {
                // A generic SDK/DB error can follow a committed R2 write.
                // Never imply that a client can safely begin a replacement PUT.
                console.warn("Reel R2 upload outcome requires reconciliation");
                return res.status(409).json({
                    success: false,
                    code: "R2_UPLOAD_RECONCILIATION_REQUIRED",
                    error: "Upload outcome needs review; do not retry automatically"
                });
            }
            logError('api.reels',"Reel upload error:", error);
            return res.status(500).json({
                success: false,
                error: "Could not process Reel"
            });

        } finally {
            await safeUnlink(inputPath);
            await safeUnlink(downloadedMusicPath);

            // The signed journal owns uncertainty/reconciliation. Do not
            // invoke even the legacy deferred-cleanup hook for these keys.
            if (cloudFirst && cloudUploadStarted && !filesCommitted && !signedCutoverAttempted) {
                await cleanupUnreferenced([
                    { mediaId: videoMediaId, kind: "reels", key: videoObjectKey },
                    { mediaId: thumbnailMediaId, kind: "reels", key: thumbnailObjectKey }
                ]);
            }

            // Final local bytes may already have references or preservation
            // holds after COMMIT. Unknown outcomes require reconciliation.
            if (cloudFirst || (!filesCommitted && !localOutcomeUncertain)) {
                await Promise.all([
                    safeUnlink(videoOutputPath),
                    safeUnlink(
                        thumbnailOutputPath
                    )
                ]);
            }

            releaseReelProcessor(req);
        }
    }
);


/*
 * Multer / upload errors.
 */

/*
 * DELETE /api/reels/:reelId
 *
 * Soft-delete an owned Reel and retire its unreferenced media.
 * Actual files remain available for controlled retention cleanup.
 */
router.delete(
    "/:reelId",
    requireAuth,
    async (req, res) => {
        res.set("Cache-Control", "no-store");

        const { reelId } = req.params;

        if (!isUuid(reelId)) {
            return res.status(400).json({
                success: false,
                error: "Invalid Reel ID"
            });
        }

        let rejection;
        const reject = (status, body) => {
            rejection = Object.assign(new Error(body.error), { status, body });
            throw rejection;
        };
        try {
            const payload = await accountWriterTransaction(pool, [req.user.id], async (client) => {

            const owned = await client.query(
                `SELECT id, video_media_id, thumbnail_media_id
                 FROM reels
                 WHERE id = $1
                   AND account_id = $2
                   AND deleted_at IS NULL
                 FOR UPDATE`,
                [reelId, req.user.id]
            );

            if (owned.rowCount !== 1) {
                return reject(404, {
                    success: false,
                    error: "Reel not found"
                });
            }

            const reel = owned.rows[0];

            await client.query(
                `UPDATE reels
                 SET deleted_at = NOW()
                 WHERE id = $1
                   AND account_id = $2
                   AND deleted_at IS NULL`,
                [reelId, req.user.id]
            );

            // Retire media only if no active content
            // still references it.
            await client.query(
                `UPDATE media_assets AS m
                 SET deleted_at = NOW()
                 WHERE m.id = ANY($1::uuid[])
                   AND m.owner_account_id = $2
                   AND m.deleted_at IS NULL

                   AND NOT EXISTS (
                       SELECT 1
                       FROM reels r
                       WHERE r.deleted_at IS NULL
                         AND (
                             r.video_media_id = m.id
                             OR r.thumbnail_media_id = m.id
                         )
                   )

                   AND NOT EXISTS (
                       SELECT 1
                       FROM posts p
                       WHERE p.media_id = m.id
                         AND p.deleted_at IS NULL
                         AND (
                             p.expires_at IS NULL
                             OR p.expires_at > NOW()
                         )
                   )

                   AND NOT EXISTS (
                       SELECT 1
                       FROM normal_profiles np
                       WHERE np.avatar_media_id = m.id
                   )`,
                [
                    [
                        reel.video_media_id,
                        reel.thumbnail_media_id
                    ],
                    req.user.id
                ]
            );

            return {
                success: true,
                deleted: true,
                reelId
            };
            }, {user:req.user, allowRestricted:true});
            return res.json(payload);

        } catch (error) {
            if (error.code === 'SOCIAL_AUTHORIZATION_DENIED') return res.status(401).json({success:false,error:'Mutation authorization is no longer valid'});
            if (error.code === 'REEL_INTERACTION_DENIED') return res.status(404).json({success:false,error:'Reel not available'});
            if (error === rejection) return res.status(rejection.status).json(rejection.body);

            logError('api.reels',
                "Delete Reel error:",
                error.name
            );

            return res.status(503).json({
                success: false,
                error: "Could not delete Reel"
            });

        }
    }
);

router.use(async (error, req, res, next) => {
    releaseReelProcessor(req);

    if (req.file?.path) {
        await safeUnlink(req.file.path);
    }

    if (error instanceof multer.MulterError) {
        if (
            error.code === "LIMIT_FILE_SIZE"
        ) {
            return res.status(413).json({
                success: false,
                error:
                    "Reel upload cannot exceed 500 MB"
            });
        }

        return res.status(400).json({
            success: false,
            error: "Invalid Reel upload"
        });
    }

    if (error) {
        return res.status(400).json({
            success: false,
            error:
                "Invalid Reel upload"
        });
    }

    next();
});

module.exports = router;
