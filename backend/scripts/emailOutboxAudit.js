"use strict";
require("dotenv").config();
const pool = require("../db");
async function main() {
    const summary = await pool.query(`
      SELECT state, count(*)::int AS n,
        (CASE WHEN state='queued' THEN EXTRACT(EPOCH FROM (now()-min(created_at)))::int ELSE NULL END) AS oldest_queue_seconds
      FROM public.basubasa_email_outbox GROUP BY state ORDER BY state`);
    const stats = Object.fromEntries(summary.rows.map(r => [r.state, r.n]));
    const oldest = summary.rows.find(r => r.state === 'queued')?.oldest_queue_seconds ?? 0;
    const suppressed = await pool.query("SELECT count(*)::int AS n FROM public.basubasa_email_suppression");
    console.log(JSON.stringify({ time: new Date().toISOString(), queue: stats,
        oldestQueuedSeconds: oldest, suppressedAddresses: suppressed.rows[0].n,
        sendingEnabled: process.env.BASUBASA_EMAIL_OUTBOX_ENABLED === "1",
        sesEventsEnabled: process.env.BASUBASA_SES_EVENTS_ENABLED === "1" }));
    if ((stats.uncertain || 0) > 0 || (stats.queued || 0) > 0 && oldest > 900) {
        console.error("EMAIL_AUDIT_ATTENTION_REQUIRED"); process.exitCode = 2;
    }
}
if (require.main === module) main().catch(err => { console.error("EMAIL_AUDIT_FAILED", err.code || err.name); process.exitCode=1; }).finally(() => pool.end());
module.exports = { main };
