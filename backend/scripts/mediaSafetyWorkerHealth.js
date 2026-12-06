"use strict";
// Strictly read-only aggregate health check, for socialapp_test only.
const path = require("node:path");
require("dotenv").config({path:path.resolve(__dirname,"../.env.test"),override:true,quiet:true});
if (process.env.DB_NAME !== "socialapp_test") throw new Error("Refusing non-disposable database");
const {Pool} = require("pg");
const pool = new Pool({host:process.env.DB_HOST,port:Number(process.env.DB_PORT||5432),database:process.env.DB_NAME,user:process.env.DB_USER,password:process.env.DB_PASSWORD});
(async () => {
 const client=await pool.connect();
 try {
  await client.query("BEGIN READ ONLY");
  const name=await client.query("SELECT current_database() AS name");
  if(name.rows[0].name!=="socialapp_test")throw Error("Unexpected database");
  const data=await client.query(`
      SELECT m.media_type,
        COUNT(*) FILTER (WHERE j.status = 'queued')::int AS queued,
        COUNT(*) FILTER (WHERE j.status = 'error' AND j.attempts < 3)::int AS retryable,
        COUNT(*) FILTER (WHERE j.status = 'error' AND j.attempts >= 3)::int AS exhausted_errors,
        COUNT(*) FILTER (WHERE j.status = 'processing' AND j.attempts >= 3 AND j.lease_expires_at < NOW())::int AS stranded_expired_leases,
        COUNT(*) FILTER (WHERE j.status = 'processing' AND j.lease_expires_at >= NOW())::int AS active_processing,
        COUNT(*) FILTER (WHERE j.status = 'review')::int AS awaiting_review
      FROM media_safety_jobs j
      JOIN media_assets m ON m.id=j.media_id
      WHERE m.media_type IN ('image','video')
      GROUP BY m.media_type ORDER BY m.media_type`);
  console.log("STAGE4A MODERATION HEALTH (socialapp_test; counts only):",JSON.stringify(data.rows));
  console.log("NO DB WRITES; NO R2 OR MODERATION API CALLS");
  await client.query("ROLLBACK");
 } catch(e){await client.query("ROLLBACK").catch(()=>{});throw e;} finally{client.release();}
})().catch(e=>{console.error("HEALTH AUDIT FAILED:",e.code||e.message);process.exitCode=1}).finally(()=>pool.end());
