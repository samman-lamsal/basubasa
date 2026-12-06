"use strict";
require("dotenv").config({quiet:true});
const pool = require("../db");
const {validateCleanupTarget} = require("../services/mediaCleanupStorage");
const {removeStoredObject} = require("../services/mediaCleanupObjectRemover");
const readiness = require("../services/identitySchemaReadiness");

async function one(id, execute, options = {}) {
    // Storage I/O is still performed inside the job's DB transaction in the
    // legacy worker. It cannot join the new account-scoped lock protocol
    // without a durable deletion lease and reattachment/evidence fencing.
    // A partially enabled rollout is also unsafe. Refuse execution BEFORE
    // opening a transaction whenever either readiness switch is enabled.
    if (execute && (readiness.IDENTITY_SCHEMA_READY === true ||
                    readiness.IDENTITY_WRITERS_READY === true)) {
        return "DEFERRED_PHYSICAL_DELETE_LEASE_REQUIRED";
    }
    const client=await pool.connect();
    let tx=false,originalError,commitAttempted=false,committed=false;
    try {
        await client.query("BEGIN");tx=true;
        await client.query("SET LOCAL lock_timeout = '3s'");
        await client.query("SET LOCAL statement_timeout = '60s'");
        const result=await client.query(`SELECT * FROM basubasa_account_media_delete_jobs
            WHERE media_id=$1 AND state IN ('pending','retry') AND next_attempt_at<=NOW()
            FOR UPDATE NOWAIT`,[id]);
        if(result.rowCount!==1)return "NO_DUE_JOB";
        const job=result.rows[0];
        validateCleanupTarget(job);
        const refs=await client.query(`SELECT COUNT(*)::int AS n FROM media_assets
            WHERE storage_provider=$1 AND object_key=$2`,[job.storage_provider,job.object_key]);
        if(refs.rows[0].n!==0) return "STILL_REFERENCED";
        if(!execute)return "SAFE_DRY_RUN";
        // Storage failure and database failure MUST be different branches. A
        // failed COMMIT after a successful delete cannot be mistaken for a
        // storage failure and converted to RETRY_SCHEDULED.
        let outcome,storageFailure;
        try { outcome=await removeStoredObject(job, options); }
        catch(error) { storageFailure=error; }
        if (storageFailure) {
            // Do not turn release-level physical-delete prohibition into a
            // retry or a successful database commit. Roll back the read-only
            // attempt, preserving job state for the accepted lease worker.
            if (storageFailure.code === "MEDIA_LEASE_PROTOCOL_UNACCEPTED") {
                return "DEFERRED_PHYSICAL_DELETE_LEASE_REQUIRED";
            }
            const cleanCode=String(storageFailure.code||storageFailure.name||"StorageError")
              .replace(/[^a-zA-Z0-9_-]/g,"").slice(0,80);

            const isUncertain = [
                "R2_OBJECT_SIZE_MISMATCH",
                "R2_OBJECT_ETAG_MISMATCH",
                "R2_OBJECT_STILL_PRESENT",
                "UNCERTAIN_STORAGE_OUTCOME",
                "MEDIA_PRESERVATION_NOT_GUARANTEED",
                "STORAGE_KEY_REASSIGNMENT_DETECTED"
            ].includes(storageFailure.code) || storageFailure.lease?.state === "uncertain" || options?.lease?.state === "uncertain";

            if (isUncertain) {
                // FAIL-CLOSED: Unresolved or uncertain deletion states prevent unsafe retries!
                const updated = await client.query(`UPDATE basubasa_account_media_delete_jobs
                  SET state='uncertain',attempt_count=attempt_count+1,last_error=$2,
                      next_attempt_at=NULL
                  WHERE media_id=$1 AND state IN ('pending','retry') RETURNING media_id`,
                  [id, cleanCode]);
                if (updated.rowCount !== 1) throw Error('AccountMediaRetryConflict');
                commitAttempted = true;
                await client.query("COMMIT");
                committed = true;
                tx = false;
                return "HALTED_UNCERTAIN_OUTCOME";
            }

            const attempts=Number(job.attempt_count)+1;
            const minutes=Math.min(1440,5*Math.pow(2,Math.min(attempts,8)));
            const updated=await client.query(`UPDATE basubasa_account_media_delete_jobs
              SET state='retry',attempt_count=attempt_count+1,last_error=$2,
                  next_attempt_at=NOW()+($3 * INTERVAL '1 minute')
              WHERE media_id=$1 AND state IN ('pending','retry') RETURNING media_id`,
              [id,cleanCode,minutes]);
            if(updated.rowCount!==1)throw Error('AccountMediaRetryConflict');
        } else {
            const updated=await client.query(`UPDATE basubasa_account_media_delete_jobs
              SET state='complete',attempt_count=attempt_count+1,last_error=NULL,
                  completed_at=NOW()
              WHERE media_id=$1 AND state IN ('pending','retry') RETURNING media_id`,[id]);
            if(updated.rowCount!==1)throw Error('AccountMediaCompletionConflict');
        }
        commitAttempted=true;
        await client.query("COMMIT");
        committed=true;
        tx=false;
        return storageFailure ? "RETRY_SCHEDULED" : "COMPLETE_"+outcome;
    } catch (error) {
        originalError=error;
        throw error;
    } finally {
        let rollbackError;
        if (tx && !commitAttempted) {
            try { await client.query("ROLLBACK"); }
            catch (error) { rollbackError=error; }
        }
        // A failed rollback leaves the connection in an unknown transaction
        // state; release(error) tells node-postgres to discard it.
        // Failed BEGIN and uncertain COMMIT must discard the connection.
        // Never issue ROLLBACK or replay after an uncertain COMMIT outcome.
        const connectionError=rollbackError ||
            (!committed && (!tx || commitAttempted) ? originalError : undefined);
        try { client.release(connectionError); }
        catch (releaseError) { if (!originalError && !rollbackError) throw releaseError; }
        if (rollbackError && !originalError) {
            const error=new Error("Account media deletion rollback failed",{cause:rollbackError});
            error.code="ACCOUNT_MEDIA_ROLLBACK_FAILED";
            throw error;
        }
    }
}

async function main(){
    const execute=process.argv.includes("--execute");
    if(execute && (process.env.BASUBASA_ACCOUNT_MEDIA_DELETE_EXECUTE!=="1" ||
       process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE!=="1")) {
        throw Error("AccountMediaDeletionDisabled");
    }
    const jobs=await pool.query(`SELECT media_id FROM basubasa_account_media_delete_jobs
      WHERE state IN ('pending','retry') AND next_attempt_at<=NOW()
      ORDER BY next_attempt_at,media_id LIMIT 3`);
    const leaseRequired=execute && (readiness.IDENTITY_SCHEMA_READY === true ||
        readiness.IDENTITY_WRITERS_READY === true);
    console.log("ACCOUNT STORAGE DELETION:",
        !execute ? "DRY RUN" : "DEFERRED_LEASE_REQUIRED");
    console.log("DUE JOBS:",jobs.rowCount);
    for(const row of jobs.rows){
        try{console.log("RESULT:",await one(row.media_id,execute));}
        catch(e){console.error("JOB ERROR:",e.code||e.name||"Error");process.exitCode=1;}
    }
    if(!execute)console.log("STORAGE UNCHANGED");
}
if(require.main===module){main().catch(e=>{console.error("STORAGE WORKER FAILED:",e.code||e.message);process.exitCode=1;})
 .finally(async()=>{await pool.end()});}
module.exports={one};
