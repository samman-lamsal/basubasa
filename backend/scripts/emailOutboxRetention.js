"use strict";
require("dotenv").config();
const pool = require("../db");
async function main() {
    if (process.env.NODE_ENV === "test") throw new Error("RETENTION_NOT_ALLOWED_IN_TEST_MODE");
    const result = await pool.query(`SELECT count(*)::int AS n
      FROM public.basubasa_email_outbox WHERE state IN ('sent','failed','cancelled')
      AND created_at < now() - interval '45 days'`);
    console.log(`Email outbox retention candidates: ${result.rows[0].n}`);
    if (process.env.BASUBASA_EMAIL_RETENTION_EXECUTE !== "1") {
        console.log("DRY RUN; NO RECORDS DELETED"); return;
    }
    const deleted = await pool.query(`WITH chosen AS (
      SELECT id FROM public.basubasa_email_outbox
      WHERE state IN ('sent','failed','cancelled') AND created_at < now()-interval '45 days'
      ORDER BY id LIMIT 100 FOR UPDATE SKIP LOCKED)
      DELETE FROM public.basubasa_email_outbox p USING chosen WHERE p.id=chosen.id RETURNING p.id`);
    console.log(`TERMINAL EMAIL JOBS REMOVED: ${deleted.rowCount}`);
    // Never delete queued, sending or uncertain records automatically.
}
if (require.main === module) main().catch(err => { console.error("EMAIL_RETENTION_FAILED", err.code || err.name); process.exitCode=1; }).finally(() => pool.end());
module.exports = { main };
