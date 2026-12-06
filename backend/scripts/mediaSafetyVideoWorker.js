"use strict";

require("dotenv").config({ quiet: true });

const pool = require("../db");
const { runOne } = require("../services/mediaSafetyVideoWorker");

(async () => {
    try {
        await runOne();
    } catch (error) {
        console.error(
            "VIDEO WORKER FAILED:",
            error.code || error.name
        );
        process.exitCode = 1;
    } finally {
        await pool.end();
    }
})();
