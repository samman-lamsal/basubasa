"use strict";

require("dotenv").config({ quiet: true });

const pool = require("../db");
const worker = require("../services/mediaSafetyWorker");

async function main() {
    const command = process.argv[2];

    if (command === "enqueue-image") {
        const mediaId = process.argv[3];

        if (!mediaId) {
            throw new Error("Media ID required");
        }

        const created = await worker.enqueueImage(mediaId);

        console.log(
            created
                ? "IMAGE SCAN JOB: QUEUED"
                : "IMAGE SCAN JOB: ALREADY EXISTS OR INELIGIBLE"
        );

    } else if (command === "run-once") {
        await worker.runOne();

    } else {
        throw new Error(
            "Use enqueue-image <mediaId> or run-once"
        );
    }
}

main()
    .catch(error => {
        console.error(
            "SAFETY WORKER:",
            error.name || "Error"
        );

        process.exitCode = 1;
    })
    .finally(async () => {
        await pool.end();
    });
