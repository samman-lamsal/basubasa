"use strict";

// Shared, single-client transaction boundary for copyright and Reel audio
// rights workflows. Always finish the transaction before exposing a result.
// A failed COMMIT has an uncertain outcome: discard the pooled connection
// even if an attempted later ROLLBACK might succeed.
async function rightsReviewTransaction(pool, work, abortProperty) {
    if (!pool || typeof pool.connect !== "function" || typeof work !== "function" ||
        !["abort", "rollback"].includes(abortProperty)) {
        throw new TypeError("A pool, work callback, and known abort property are required");
    }
    const client = await pool.connect();
    let state = "beginning";
    let disposeError = null;
    let originalError;
    try {
        await client.query("BEGIN");
        state = "in_transaction";
        await client.query("SET LOCAL lock_timeout = '2500ms'");
        const result = await work(client);
        // Do not accidentally COMMIT after a missing/malformed work result.
        if (!result || typeof result !== "object") {
            throw new TypeError("Rights transaction callback must return an outcome");
        }
        if (Object.hasOwn(result, abortProperty) && typeof result[abortProperty] !== "boolean") {
            throw new TypeError("Rights transaction abort signal must be boolean");
        }
        const aborted = result[abortProperty] === true;
        state = aborted ? "rolling_back" : "committing";
        await client.query(aborted ? "ROLLBACK" : "COMMIT");
        state = "complete";
        return result;
    } catch (error) {
        originalError = error;
        if (state === "in_transaction") {
            try {
                await client.query("ROLLBACK");
                state = "complete";
            } catch (rollbackError) {
                // Retain the original exception while preventing pool reuse.
                disposeError = rollbackError;
            }
        } else if (state !== "complete") {
            // BEGIN, explicit ROLLBACK or COMMIT may have left a transaction
            // uncertain. None of these connections may re-enter the pool.
            disposeError = error;
        }
        throw error;
    } finally {
        try { client.release(disposeError); } catch (releaseError) { if (!originalError) throw releaseError; }
    }
}
module.exports = rightsReviewTransaction;
