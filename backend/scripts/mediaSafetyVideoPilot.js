"use strict";

require("dotenv").config({ quiet: true });

const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");

const pool = require("../db");
const r2 = require("../services/r2Storage");
const {
    moderateImageBuffer
} = require("../services/openaiModeration");

const exec = promisify(execFile);

const MEDIA_ID =
    "5993915d-e316-4dd7-8215-0b0aeef7cbcb";

const REEL_ID =
    "e301b41b-5393-479c-ae1b-32a224d5e5dc";

const MAX_VIDEO_BYTES = 50_000_000;
const MAX_FRAMES = 12;

async function main() {
    const found = await pool.query(
        `SELECT m.object_key, m.size_bytes
         FROM media_assets m
         JOIN reels r ON r.video_media_id = m.id
         JOIN accounts a ON a.id = m.owner_account_id
         WHERE m.id = $1
           AND r.id = $2
           AND r.deleted_at IS NULL
           AND m.deleted_at IS NULL
           AND m.status = 'ready'
           AND m.media_type = 'video'
           AND m.mime_type = 'video/mp4'
           AND m.storage_provider = 'r2'
           AND a.status = 'active'`,
        [MEDIA_ID, REEL_ID]
    );

    if (found.rowCount !== 1) {
        throw new Error("Pilot Reel unavailable");
    }

    const media = found.rows[0];
    const expectedSize = Number(media.size_bytes);

    if (
        !Number.isSafeInteger(expectedSize) ||
        expectedSize < 16 ||
        expectedSize > MAX_VIDEO_BYTES ||
        !/^reels\/videos\/[0-9a-f-]{36}\.mp4$/i
            .test(media.object_key)
    ) {
        throw new Error("Invalid video metadata");
    }

    const existing = await pool.query(
        `SELECT status
         FROM media_safety_jobs
         WHERE media_id = $1`,
        [MEDIA_ID]
    );

    if (existing.rowCount) {
        throw new Error(
            "Existing video job: " + existing.rows[0].status
        );
    }

    // Create and claim only this controlled pilot job.
    await pool.query(
        `INSERT INTO media_safety_jobs(media_id)
         VALUES($1)`,
        [MEDIA_ID]
    );

    const claimed = await pool.query(
        `UPDATE media_safety_jobs
         SET status = 'processing',
             attempts = attempts + 1,
             lease_expires_at = NOW() + INTERVAL '15 minutes',
             updated_at = NOW()
         WHERE media_id = $1
           AND status = 'queued'
         RETURNING media_id`,
        [MEDIA_ID]
    );

    if (claimed.rowCount !== 1) {
        throw new Error("Could not claim video job");
    }

    let temporaryDirectory;

    try {
        temporaryDirectory = await fs.mkdtemp(
            path.join(os.tmpdir(), "basubasa-video-safety-")
        );

        console.log("VIDEO MODERATION JOB: CLAIMED");

        const signedUrl = await r2.createSignedReadUrl({
            kind: "reels",
            key: media.object_key,
            expiresIn: 60
        });

        const response = await fetch(signedUrl, {
            redirect: "error",
            signal: AbortSignal.timeout(30000)
        });

        if (!response.ok || !response.body) {
            throw new Error("Private video download failed");
        }

        const chunks = [];
        let total = 0;

        for await (const chunk of response.body) {
            total += chunk.length;

            if (total > MAX_VIDEO_BYTES) {
                throw new Error("Video exceeds safety limit");
            }

            chunks.push(Buffer.from(chunk));
        }

        const buffer = Buffer.concat(chunks);

        if (
            buffer.length !== expectedSize ||
            buffer.toString("ascii", 4, 8) !== "ftyp"
        ) {
            throw new Error("Video integrity check failed");
        }

        const filename = path.join(
            temporaryDirectory, "private-video.mp4"
        );

        await fs.writeFile(filename, buffer, {
            mode: 0o600,
            flag: "wx"
        });

        console.log("PRIVATE R2 VIDEO: VERIFIED");

        const probe = await exec(
            "ffprobe",
            [
                "-v", "error",
                "-show_entries", "format=duration",
                "-of", "default=noprint_wrappers=1:nokey=1",
                filename
            ],
            { timeout: 15000 }
        );

        const duration = Number(probe.stdout.trim());

        if (
            !Number.isFinite(duration) ||
            duration <= 0 ||
            duration > 60.5
        ) {
            throw new Error("Invalid Reel duration");
        }

        const interval = Math.max(
            1,
            Math.ceil(duration / MAX_FRAMES)
        );

        await exec(
            "ffmpeg",
            [
                "-nostdin",
                "-hide_banner",
                "-loglevel", "error",
                "-i", filename,
                "-vf", `fps=1/${interval}`,
                "-frames:v", String(MAX_FRAMES),
                "-q:v", "5",
                path.join(
                    temporaryDirectory, "frame-%03d.jpg"
                )
            ],
            {
                timeout: 90000,
                maxBuffer: 1000000
            }
        );

        const frames = (
            await fs.readdir(temporaryDirectory)
        ).filter(
            name => /^frame-\d{3}\.jpg$/.test(name)
        ).sort();

        if (
            frames.length === 0 ||
            frames.length > MAX_FRAMES
        ) {
            throw new Error("Invalid extracted frame count");
        }

        console.log("VIDEO FRAMES EXTRACTED:", frames.length);

        const flaggedFrames = [];

        for (let i = 0; i < frames.length; i++) {
            const frame = await fs.readFile(
                path.join(temporaryDirectory, frames[i])
            );

            const result = await moderateImageBuffer(
                frame,
                "image/jpeg"
            );

            if (result.decision !== "candidate_clear") {
                flaggedFrames.push(i + 1);
            }

            console.log(
                `Frame ${i + 1}/${frames.length}:`,
                result.decision
            );
        }

        const summary = {
            scan_type: "sampled_video_frames",
            frames_scanned: frames.length,
            sampling_interval_seconds: interval,
            flagged_frame_numbers: flaggedFrames,
            further_review_required: true
        };

        // Sampling cannot prove the entire video is safe.
        // Always retain this pilot in review status.
        const saved = await pool.query(
            `UPDATE media_safety_jobs
             SET status = 'review',
                 model_provider = 'openai',
                 model_version = 'omni-moderation-latest',
                 result_summary = $2::jsonb,
                 completed_at = NOW(),
                 lease_expires_at = NULL,
                 last_error_code = NULL,
                 updated_at = NOW()
             WHERE media_id = $1
               AND status = 'processing'
             RETURNING media_id`,
            [MEDIA_ID, JSON.stringify(summary)]
        );

        if (saved.rowCount !== 1) {
            throw new Error("Could not save AI result");
        }

        console.log(
            "SUSPICIOUS FRAMES:",
            flaggedFrames.length
        );
        console.log("AI VIDEO JOB: SAVED FOR REVIEW");
        console.log("PUBLICATION STATUS: UNCHANGED");
        console.log("BASUBASA R2 VIDEO FRAME PILOT: PASSED");

    } catch (error) {
        await pool.query(
            `UPDATE media_safety_jobs
             SET status = 'error',
                 last_error_code = 'VideoPilotError',
                 next_attempt_at =
                     NOW() + INTERVAL '15 minutes',
                 lease_expires_at = NULL,
                 updated_at = NOW()
             WHERE media_id = $1
               AND status = 'processing'`,
            [MEDIA_ID]
        ).catch(() => {});

        throw error;

    } finally {
        if (temporaryDirectory) {
            await fs.rm(temporaryDirectory, {
                recursive: true,
                force: true
            });
        }
    }
}

main()
    .catch(error => {
        console.error(
            "VIDEO PILOT FAILED:",
            error.message
        );
        process.exitCode = 1;
    })
    .finally(async () => {
        await pool.end();
    });
