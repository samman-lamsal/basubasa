"use strict";

const {
    makeRestrictedReceiptReader,
    readAttestedR2BytesForScan
} = require("./r2ScannerAttestedBytes");

/**
 * Creates an attested R2 reader function for scanner workers.
 *
 * Enforces:
 * - Isolated R2 reader with headObject and getObject functions.
 * - Separate workerPool (receipt login) and webPool (normal app login).
 * - Receipt role check against pg_roles.
 * - Cryptographic SHA-256 byte verification and TOCTOU prevention.
 */
function makeAttestedWorkerRead({ workerPool, webPool, r2 } = {}) {
    if (!r2 || typeof r2.headObject !== "function" || typeof r2.getObject !== "function") {
        const error = new Error("Attested R2 scanner requires an isolated R2 reader");
        error.code = "R2_SCANNER_STORAGE_INVALID";
        throw error;
    }
    const receiptReader = makeRestrictedReceiptReader({ workerPool, webPool });
    return async function readVerifiedR2Bytes(media) {
        return readAttestedR2BytesForScan({ media, receiptReader, r2 });
    };
}

/**
 * Composes a production-capable, trusted R2 byte reader for the scheduled moderation worker.
 *
 * When dependencies are not explicitly supplied, retrieves them safely:
 * - r2: Production r2Storage service.
 * - webPool: Standard application pool from backend/db.
 * - workerPool: Dedicated receipt LOGIN, separately restricted from the web role.
 *
 * Fails closed if any required configuration, credential, or interface is absent.
 */
function composeProductionR2Reader({ workerPool = null, webPool = null, r2 = null, logger = console } = {}) {
    let activeWorkerPool = workerPool;
    let ownsWorkerPool = false;
    const receiptPassword = process.env.BASUBASA_SCANNER_RECEIPT_DB_PASSWORD || process.env.DB_RECEIPT_PASSWORD;
    if (!activeWorkerPool && !receiptPassword) {
        const error = new Error("Scanner receipt database credentials not configured");
        error.code = "R2_SCANNER_RECEIPT_CONFIG_MISSING";
        throw error;
    }
    const activeR2 = r2 || require("./r2Storage");
    const activeWebPool = webPool || require("../db");
    if (!activeR2 || typeof activeR2.headObject !== "function" || typeof activeR2.getObject !== "function" ||
        !activeWebPool) {
        throw new TypeError("Separate scanner storage and web database interfaces required");
    }
    if (!activeWorkerPool) {
        const { Pool } = require("pg");
        const { databaseConfig } = require("../config/database");
        const baseConfig = databaseConfig(process.env);

        activeWorkerPool = new Pool({
            ...baseConfig,
            user: process.env.BASUBASA_SCANNER_RECEIPT_DB_USER || "basubasa_r2_scan_receipt_login",
            password: receiptPassword,
            max: 2,
            idleTimeoutMillis: 5000,
            allowExitOnIdle: true
        });
        ownsWorkerPool = true;
    }

    const reader = makeAttestedWorkerRead({
        workerPool: activeWorkerPool,
        webPool: activeWebPool,
        r2: activeR2
    });
    let closing;
    // Borrowed pools remain caller-owned. The scheduled entrypoint closes only
    // the pool created here, including after a scan or worker setup failure.
    reader.close = () => {
        if (!closing) closing = ownsWorkerPool ? Promise.resolve().then(() => activeWorkerPool.end()) : Promise.resolve();
        return closing;
    };
    return reader;
}

module.exports = { makeAttestedWorkerRead, composeProductionR2Reader };

