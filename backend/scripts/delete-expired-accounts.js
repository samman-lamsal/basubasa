"use strict";

require("dotenv").config({quiet:true});
const pool = require("../db");
const { deleteOne } = require("../services/accountDeletionSafe");

async function run() {
    // Safe by default. Explicit approval required for DB account removal.
    const execute = process.argv.includes("--execute");
    if (execute && process.env.BASUBASA_ACCOUNT_DELETION_EXECUTE !== "1") {
        throw Error("AccountDeletionExecuteDisabled");
    }
    const expired = await pool.query(`
        SELECT id FROM accounts WHERE status='pending_deletion'
          AND deletion_requested_at IS NOT NULL
          AND deletion_requested_at <= NOW()-INTERVAL '30 days'
        ORDER BY deletion_requested_at,id LIMIT 100`);
    console.log("ACCOUNT DELETION:",execute?"ENABLED":"DRY RUN");
    console.log("EXPIRED ACCOUNTS:",expired.rowCount);
    if (!execute) {
        console.log("DATABASE UNCHANGED; STORAGE UNCHANGED");
        return;
    }
    const totals = {deleted:0,deferred:0,failed:0,skipped:0};
    for (const row of expired.rows) {
        try {
            const status = await deleteOne(pool,row.id);
            console.log("ACCOUNT DELETION RESULT:",status);
            if(status.startsWith("DELETED")) totals.deleted++;
            else if(status.startsWith("DEFERRED")) totals.deferred++;
            else totals.skipped++;
        } catch (error) {
            console.error("ACCOUNT DELETION FAILED:",error.code||error.name||"Error");
            totals.failed++;
        }
    }
    console.log("ACCOUNT DELETION SUMMARY:",JSON.stringify(totals));
    if(totals.failed) process.exitCode=1;
}

if (require.main === module) {
    run().catch(e => {console.error("ACCOUNT CLEANUP FATAL:",e.code||e.message);process.exitCode=1;})
      .finally(async()=>{await pool.end();});
}
module.exports={run};
