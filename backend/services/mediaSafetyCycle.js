"use strict";

// One cycle remains strictly sequential on the 1-vCPU deployment.
// A failed image job must not prevent the separate video check.
// Report the cycle as failed after all bounded attempts have run.

const IMAGE_ATTEMPTS = 3;
const VIDEO_ATTEMPTS = 1;
const {moderationFailureCode} = require('./moderationFailureCode');

function errorCode(error) {
    return moderationFailureCode(error, 'ModerationWorkerError');
}

async function runModerationCycle({ imageRunOne, videoRunOne, logger = console }) {
    if (typeof imageRunOne !== "function" || typeof videoRunOne !== "function") {
        throw new TypeError("Moderation worker functions required");
    }
    if (!logger || typeof logger.log !== "function" || typeof logger.error !== "function") {
        throw new TypeError("Logger must support log and error");
    }

    const failed = [];
    const kinds = [
        ["IMAGE", IMAGE_ATTEMPTS, imageRunOne],
        ["VIDEO", VIDEO_ATTEMPTS, videoRunOne]
    ];

    logger.log("=== BASUBASA AI MODERATION CYCLE ===");
    for (const [kind, limit, worker] of kinds) {
        for (let attempt = 1; attempt <= limit; attempt++) {
            logger.log(`${kind} JOB ATTEMPT ${attempt}/${limit}`);
            try {
                await worker();
            } catch (error) {
                const code = errorCode(error);
                failed.push({ kind, code });
                logger.error(`${kind} ATTEMPT FAILED: ${code}`);
            }
        }
    }

    logger.log(`MODERATION CYCLE FINISHED: 4 ATTEMPTS, ${failed.length} FAILED`);
    if (failed.length) {
        const error = new Error("One or more moderation attempts failed");
        error.code = "ModerationCyclePartialFailure";
        error.failures = failed.length;
        throw error;
    }
    return { attempts: IMAGE_ATTEMPTS + VIDEO_ATTEMPTS, failed: 0 };
}

module.exports = { runModerationCycle };
