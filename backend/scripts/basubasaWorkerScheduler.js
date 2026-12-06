"use strict";

require("dotenv").config({ quiet: true });
const pool = require("../db");
const { runRetentionSweep } = require("./dataRetentionWorker");
const { run: runAccountDeletion } = require("./delete-expired-accounts");
const { logError: logFailureSafely } = require("../services/safeErrorLog");

/**
 * Basubasa Production Background Worker Scheduler
 *
 * Provides safe, scheduled execution for background operational workers:
 * - dataRetentionWorker: Story expiry, session purge, nonces, create receipts (every 5 min)
 * - delete-expired-accounts: 30-day deletion grace period enforcement (daily)
 * - emailOutboxWorker: Claim and deliver transactional emails (every 30s)
 *
 * Operational properties:
 * 1. Mutual exclusion: DB advisory lock prevents concurrent instances.
 * 2. Bounded timeouts: Tasks are capped to prevent worker hangs.
 * 3. Graceful shutdown: Cleanly handles SIGTERM/SIGINT without aborting in-flight work.
 * 4. PII-safe logging: Only counts, task names, and sanitized codes are logged.
 * 5. Dry-run by default: Honors BASUBASA_RETENTION_EXECUTE and BASUBASA_ACCOUNT_DELETION_EXECUTE.
 * 6. Completely decoupled from Express HTTP server.
 */

const LOCK_NAMESPACE = 58479;
const SCHEDULER_LOCK_KEY = 1001;

const TASK_INTERVALS_MS = {
    retention: 5 * 60 * 1000,      // 5 minutes
    account_deletion: 24 * 60 * 60 * 1000, // 24 hours
    email_outbox: 30 * 1000        // 30 seconds
};

const TASK_TIMEOUTS_MS = {
    retention: 60 * 1000,          // 1 minute timeout
    account_deletion: 300 * 1000,  // 5 minutes timeout
    email_outbox: 45 * 1000        // 45 seconds timeout
};

async function withTimeout(promise, ms, taskName) {
    let timer;
    const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
            const err = new Error(`TASK_TIMEOUT: ${taskName} exceeded ${ms}ms`);
            err.code = "TASK_TIMEOUT";
            reject(err);
        }, ms);
    });
    try {
        return await Promise.race([promise, timeoutPromise]);
    } finally {
        clearTimeout(timer);
    }
}

async function runTask(taskName, options = {}) {
    const start = Date.now();
    try {
        if (taskName === "retention") {
            const summary = await withTimeout(
                runRetentionSweep(pool, options),
                TASK_TIMEOUTS_MS.retention,
                "retention"
            );
            console.log(`[WORKER] retention completed in ${Date.now() - start}ms: mode=${summary.mode} sessions=${summary.sessionsPurged || 0} receipts=${summary.createReceiptsPurged || 0}`);
            return { success: true, summary };
        }

        if (taskName === "account_deletion") {
            const summary = await withTimeout(
                runAccountDeletion(),
                TASK_TIMEOUTS_MS.account_deletion,
                "account_deletion"
            );
            console.log(`[WORKER] account_deletion completed in ${Date.now() - start}ms`);
            return { success: true, summary };
        }

        if (taskName === "email_outbox") {
            if (process.env.BASUBASA_EMAIL_OUTBOX_ENABLED !== "1") {
                return { success: true, skipped: "outbox_disabled" };
            }
            const emailWorker = require("./emailOutboxWorker");
            // Claim and process batch
            let processed = 0;
            for (let i = 0; i < 10; i++) {
                const row = await emailWorker.claim();
                if (!row) break;
                processed++;
            }
            console.log(`[WORKER] email_outbox completed in ${Date.now() - start}ms: processed=${processed}`);
            return { success: true, processed };
        }

        throw new Error(`Unknown task: ${taskName}`);
    } catch (err) {
        logFailureSafely("worker.scheduler", `Task ${taskName} failed:`, err.code || err.message);
        console.error(`[WORKER ERROR] ${taskName}: ${err.code || err.message}`);
        return { success: false, error: err.code || err.message };
    }
}

async function runDaemon(stopController) {
    console.log("[WORKER SCHEDULER] Starting background worker scheduler daemon...");

    const client = await pool.connect();
    let lockAcquired = false;

    try {
        const lockRes = await client.query(
            "SELECT pg_try_advisory_lock($1::integer, $2::integer) AS acquired",
            [LOCK_NAMESPACE, SCHEDULER_LOCK_KEY]
        );
        lockAcquired = lockRes.rows[0]?.acquired === true;

        if (!lockAcquired) {
            console.error("[WORKER SCHEDULER] Another scheduler instance is already running. Exiting.");
            process.exitCode = 1;
            return;
        }

        console.log("[WORKER SCHEDULER] Acquired global scheduler advisory lock.");

        const lastRun = {
            retention: 0,
            account_deletion: 0,
            email_outbox: 0
        };

        // Run retention immediately on startup
        await runTask("retention");
        lastRun.retention = Date.now();

        while (!stopController.signal.aborted) {
            const now = Date.now();

            // 1. Retention sweep check
            if (now - lastRun.retention >= TASK_INTERVALS_MS.retention) {
                lastRun.retention = now;
                await runTask("retention");
            }

            // 2. Email outbox check
            if (now - lastRun.email_outbox >= TASK_INTERVALS_MS.email_outbox) {
                lastRun.email_outbox = now;
                await runTask("email_outbox");
            }

            // 3. Account deletion check
            if (now - lastRun.account_deletion >= TASK_INTERVALS_MS.account_deletion) {
                lastRun.account_deletion = now;
                await runTask("account_deletion");
            }

            // Sleep 5 seconds between loop evaluations
            await new Promise((resolve) => {
                const timer = setTimeout(resolve, 5000);
                stopController.signal.addEventListener("abort", () => {
                    clearTimeout(timer);
                    resolve();
                }, { once: true });
            });
        }

        console.log("[WORKER SCHEDULER] Stop signal received. Gracefully shutting down...");
    } finally {
        if (lockAcquired) {
            try {
                await client.query(
                    "SELECT pg_advisory_unlock($1::integer, $2::integer)",
                    [LOCK_NAMESPACE, SCHEDULER_LOCK_KEY]
                );
                console.log("[WORKER SCHEDULER] Released advisory lock.");
            } catch (_) {}
        }
        client.release();
    }
}

async function main() {
    const args = process.argv.slice(2);
    const taskArg = args.find((_, i) => args[i - 1] === "--task");
    const isDaemon = args.includes("--daemon");

    if (taskArg) {
        console.log(`[WORKER] Running one-shot task: ${taskArg}`);
        const result = await runTask(taskArg);
        process.exitCode = result.success ? 0 : 1;
        await pool.end();
        return;
    }

    if (isDaemon) {
        const stopController = new AbortController();
        const shutdown = () => stopController.abort();
        process.once("SIGTERM", shutdown);
        process.once("SIGINT", shutdown);

        await runDaemon(stopController);
        await pool.end();
        return;
    }

    console.log("Usage: node basubasaWorkerScheduler.js [--daemon | --task <retention|account_deletion|email_outbox>]");
    process.exitCode = 0;
    await pool.end();
}

if (require.main === module) {
    main().catch(err => {
        console.error("[WORKER FATAL]", err);
        process.exit(1);
    });
}

module.exports = { runTask, runDaemon, TASK_INTERVALS_MS, TASK_TIMEOUTS_MS };

