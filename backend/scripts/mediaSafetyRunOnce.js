"use strict";

const { runModerationCycle } = require("../services/mediaSafetyCycle");
let legacy;
function legacyWorkers() {
    if (!legacy) {
        require("dotenv").config({ quiet: true });
        legacy = {pool:require("../db"), image:require("../services/mediaSafetyWorker"),
            video:require("../services/mediaSafetyVideoWorker")};
    }
    return legacy;
}

// NO ACTIVE R2 CUTOVER. The installed one-vCPU scheduled task still invokes
// this file without arguments and retains the existing fail-closed behavior.
// An explicit R2 cutover flag selects production composition; credentials,
// role validation and attestation are still required. This source does not
// enable that flag or grant deployment approval.
async function runOnce({ attestedCycle = null, restrictedCycle = null, workers = null, readVerifiedR2Bytes = null, logger = console } = {}) {
    let composedReader = null;
    if (restrictedCycle !== null) {
        const {isRestrictedScannerCycle} = require("../services/restrictedScannerCycle");
        if (attestedCycle !== null || !isRestrictedScannerCycle(restrictedCycle)) {
            const error = new Error("Untrusted restricted scanner cycle");
            error.code = "R2_SCANNER_UNTRUSTED_PORT";throw error;
        }
        return restrictedCycle.run({logger});
    }
    if (attestedCycle !== null) {
        if (process.env.NODE_ENV !== "test" ||
            process.env.BASUBASA_EXPLICIT_LOCAL_SCANNER_ACCEPTANCE !== "YES") {
            const error = new Error("R2 moderation cutover is not accepted");
            error.code = "R2_SCANNER_NOT_RELEASED";
            throw error;
        }
        // Lazy import: the production cron path cannot even load a review
        // adapter or infer an R2 credential source.
        const { isLocalAttestedModerationPort } = require(
            "../../review_proposals/r2ModerationScheduledPort_20261020_REVIEW_ONLY.cjs"
        );
        if (!isLocalAttestedModerationPort(attestedCycle)) {
            const error = new Error("Untrusted moderation-cycle port");
            error.code = "R2_SCANNER_UNTRUSTED_PORT";
            throw error;
        }
        return attestedCycle.run({ logger });
    }
    if (readVerifiedR2Bytes !== null) {
        if (process.env.NODE_ENV !== "test" ||
            process.env.BASUBASA_EXPLICIT_LOCAL_SCANNER_ACCEPTANCE !== "YES") {
            const error = new Error("R2 moderation cutover is not accepted");
            error.code = "R2_SCANNER_NOT_RELEASED";
            throw error;
        }
        if (typeof readVerifiedR2Bytes !== "function") {
            const error = new Error("Untrusted R2 byte reader");
            error.code = "R2_SCANNER_UNTRUSTED_READER";
            throw error;
        }
    } else if (process.env.BASUBASA_R2_SCANNER_ENABLED === "1") {
        // Production cutover enabled: compose the trusted, journal-attested R2 reader.
        // Fails closed if receipt credentials, database permissions, or R2 storage are unverified.
        const { composeProductionR2Reader } = require("../services/r2ScannerWorkerComposition");
        readVerifiedR2Bytes = composeProductionR2Reader({ logger });
        composedReader = readVerifiedR2Bytes;
    }
    try {
    if (workers !== null && (!workers || !workers.image || typeof workers.image.runOne !== "function" || !workers.video || typeof workers.video.runOne !== "function")) {
        const error = new Error("Invalid moderation workers supplied");
        error.code = "R2_SCANNER_INVALID_WORKERS";
        throw error;
    }
    const activeWorkers = workers || legacyWorkers();
    const imageWorker = activeWorkers.image;
    const videoWorker = activeWorkers.video;
    if (typeof readVerifiedR2Bytes === "function") {
        return await runModerationCycle({
            imageRunOne: () => imageWorker.runOne({ readVerifiedR2Bytes }),
            videoRunOne: () => videoWorker.runOne({ readVerifiedR2Bytes }),
            logger
        });
    }
    return await runModerationCycle({
        imageRunOne: imageWorker.runOne,
        videoRunOne: videoWorker.runOne,
        logger
    });
    } finally {
        if (composedReader) await composedReader.close();
    }
}

if (require.main === module) {
    runOnce()
        .catch(error => {
            console.error(
                "MODERATION CYCLE FAILED:",
                error.code || "ModerationCycleError"
            );
            process.exitCode = 1;
        })
        .finally(async () => {
            try {
                if (legacy) await legacy.pool.end();
            } catch (error) {
                console.error("MODERATION DB SHUTDOWN FAILED");
                process.exitCode = 1;
            }
        });
}

module.exports = { runOnce };
