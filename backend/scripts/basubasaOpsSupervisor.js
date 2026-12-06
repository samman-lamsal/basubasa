"use strict";

// New isolated staging-only background supervisor; never imported by server.js.
// NOT a publication scheduler and NOT a cleanup executor.
const fs = require("node:fs");
const path = require("node:path");
const {setTimeout: sleep} = require("node:timers/promises");
const policy = require("../services/basubasaOpsPolicy");

function safeCode(e) {
    const code = String(e?.code || e?.message || e?.name || "WorkerFailure");
    return /^[A-Za-z][A-Za-z0-9_]{2,70}$/.test(code) ? code : "WorkerFailure";
}

async function getCounts(pool) {
    const client = await pool.connect();
    try {
        await client.query("BEGIN READ ONLY");
        await client.query("SET LOCAL statement_timeout = '5000ms'");
        const where = await client.query("SELECT current_database() AS name, inet_server_addr() IS NULL AS local_socket");
        if (where.rows[0]?.name !== "socialapp_test" || where.rows[0]?.local_socket !== true) {
            throw new Error("NONLOCAL_DATABASE_CONNECTION");
        }
        const counts = await client.query(`
          SELECT m.media_type,
             COUNT(*) FILTER (WHERE j.next_attempt_at<=NOW() AND (
                j.status='queued' OR (j.status='error' AND j.attempts<3)
                OR (j.status='processing' AND j.lease_expires_at<NOW() AND j.attempts<3)
             ))::integer AS due,
             COUNT(*) FILTER (WHERE j.status='review')::integer AS review,
             COUNT(*) FILTER (WHERE j.status='processing' AND j.lease_expires_at>=NOW())::integer AS active,
             COUNT(*) FILTER (WHERE (j.status='error' AND j.attempts>=3)
                 OR (j.status='processing' AND j.attempts>=3 AND j.lease_expires_at<NOW()))::integer AS exhausted
          FROM public.media_safety_jobs j
          JOIN public.media_assets m ON m.id=j.media_id
          WHERE m.media_type IN ('image','video')
          GROUP BY m.media_type ORDER BY m.media_type
        `);
        const out = {image: 0, video: 0, review: 0, active: 0, exhausted: 0};
        for (const r of counts.rows) {
            out[r.media_type] = Number(r.due);
            out.review += Number(r.review);
            out.active += Number(r.active);
            out.exhausted += Number(r.exhausted);
        }
        await client.query("ROLLBACK");
        return out;
    } catch (e) {
        await client.query("ROLLBACK").catch(() => {});
        throw e;
    } finally {
        client.release();
    }
}

async function acquireLock(pool) {
    const client = await pool.connect();
    try {
        const acquired = await client.query("SELECT pg_try_advisory_lock($1::integer, $2::integer) AS locked", policy.LOCK_KEYS);
        if (acquired.rows[0]?.locked !== true) {
            client.release();
            return null;
        }
        return async () => {
            let broken = false;
            try {
                const released = await client.query("SELECT pg_advisory_unlock($1::integer, $2::integer) AS released", policy.LOCK_KEYS);
                if (released.rows[0]?.released !== true) broken = true;
            } catch (_) { broken = true; }
            client.release(broken ? new Error("AdvisoryLockReleaseFailed") : undefined);
            if (broken) throw new Error("AdvisoryLockReleaseFailed");
        };
    } catch (e) {
        client.release(new Error("LockAcquireFailure"));
        throw e;
    }
}

async function main() {
    const mode = policy.validateMode(process.argv.slice(2));
    const root = fs.realpathSync(path.resolve(__dirname, ".."));
    // No .env, credential file or module import before confirming exact staging root.
    if (root !== policy.ROOT) throw new Error("STAGING_SOURCE_ROOT_REQUIRED");
    // Existing .env.test may set DB user/password; it cannot override explicit env vars.
    require("dotenv").config({path: path.join(root, ".env.test"), override: false, quiet: true});
    policy.verifyStaging({env: process.env, realRoot: root, mode});
    const pollSeconds = policy.verifyPollSeconds(process.env.BASUBASA_OPS_POLL_SECONDS);
    // Require local-only pg socket and exact DB name. Do not depend on production .env.
    const {Pool} = require("pg");
    const pool = new Pool({
        host: "/var/run/postgresql", database: "socialapp_test", port: Number(process.env.DB_PORT || 5432),
        user: process.env.DB_USER || undefined, password: process.env.DB_PASSWORD || undefined,
        max: 2, connectionTimeoutMillis: 5000, idleTimeoutMillis: 5000
    });
    let release = null;
    let workerPool = null;
    let stop = false;
    const stopSignal = new AbortController();
    const shutdown = () => {
        if (!stop) { stop = true; stopSignal.abort(); console.log("GRACEFUL_STOP_REQUESTED"); }
    };
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
    try {
        const initial = await getCounts(pool);
        console.log("BASUBASA OPS: LOCAL STAGING ONLY; NO PUBLICATION OR CLEANUP");
        console.log("MEDIA SAFETY QUEUE COUNTS:", JSON.stringify(initial));
        if (mode === "--status") {
            console.log("STAGING READ-ONLY STATUS: PASS");
            return;
        }
        release = await acquireLock(pool);
        if (!release) throw new Error("SUPERVISOR_ALREADY_RUNNING");
        // Recheck after lock, before loading actual worker modules.
        policy.verifyStaging({env: process.env, realRoot: root, mode});
        workerPool = require("../db");
        policy.verifySourcePool(workerPool.options);
        const runImage = require("../services/mediaSafetyWorker").runOne;
        const runVideo = require("../services/mediaSafetyVideoWorker").runOne;
        if (typeof runImage !== "function" || typeof runVideo !== "function") {
            throw new Error("MEDIA_SAFETY_RUN_ONE_MISSING");
        }
        console.log("STAGING MEDIA SCAN SUPERVISOR: ENABLED; NO AUDIO PUBLICATION");
        let previous = null;
        do {
            if (stop) break;
            const counts = await getCounts(pool);
            const kind = policy.chooseKind(counts, previous);
            if (!kind) console.log("NO DUE MEDIA SAFETY JOBS");
            else {
                previous = kind;
                console.log("PROCESSING ONE", kind.toUpperCase(), "SAFETY JOB");
                // These functions own their PostgreSQL leases/retries and moderation reservations.
                if (kind === "image") await runImage(); else await runVideo();
                console.log("SINGLE MEDIA SCAN CYCLE COMPLETED; PUBLICATION UNCHANGED");
            }
            if (mode === "--once" || stop) break;
            try { await sleep(pollSeconds * 1000, undefined, {signal: stopSignal.signal}); }
            catch (e) { if (!stop || e.name !== "AbortError") throw e; }
        } while (!stop);
        console.log("STAGING SUPERVISOR EXIT: GRACEFUL");
    } finally {
        if (release) await release();
        // An in-flight job finishes before the pool closes; no forced cancellation of FFmpeg.
        if (workerPool) await workerPool.end();
        await pool.end();
        process.removeListener("SIGTERM", shutdown);
        process.removeListener("SIGINT", shutdown);
    }
}

if (require.main === module) {
    main().catch(e => {
        console.error("BASUBASA OPS STOP:", safeCode(e));
        process.exitCode = 1;
    });
}
module.exports = {getCounts, acquireLock, safeCode};
