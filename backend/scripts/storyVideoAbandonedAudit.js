"use strict";
// Read-only Stage3G2E operational audit. Does not list R2 or delete anything.
const fs = require("node:fs/promises");
const path = require("node:path");

const LIMIT_AGE_MS = 24 * 60 * 60 * 1000;
const NAME_PATTERN = {
  raw: /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.upload$/i,
  normalized: /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.mp4$/i
};

async function scanDirectory(root, name, now = Date.now()) {
  const result = { eligible: 0, bytes: 0, recent: 0, ignored: 0, symlinks: 0 };
  const directory = path.join(root, name);
  let dirStat;
  try {
    dirStat = await fs.lstat(directory);
  } catch (err) {
    if (err.code === "ENOENT") return result;
    throw err;
  }
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    throw new Error(`Unsafe ${name} directory`);
  }
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const filename = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) { result.symlinks++; continue; }
    if (!entry.isFile() || !NAME_PATTERN[name].test(entry.name)) { result.ignored++; continue; }
    const stat = await fs.lstat(filename);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) { result.ignored++; continue; }
    if (now - stat.mtimeMs < LIMIT_AGE_MS) { result.recent++; continue; }
    result.eligible++;
    result.bytes += stat.size;
  }
  return result;
}

async function scanLocal(root, now = Date.now()) {
  const stats = await fs.lstat(root).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!stats) return {
    raw: { eligible: 0, bytes: 0, recent: 0, ignored: 0, symlinks: 0 },
    normalized: { eligible: 0, bytes: 0, recent: 0, ignored: 0, symlinks: 0 }
  };
  if (!stats.isDirectory() || stats.isSymbolicLink()) throw new Error("Unsafe Story video root");
  return {
    raw: await scanDirectory(root, "raw", now),
    normalized: await scanDirectory(root, "normalized", now)
  };
}

const SQL = `
WITH sampled AS (
  SELECT m.id, m.created_at, m.public_delivery_status, m.deleted_at,
         m.status AS media_status, j.status AS job_status,
         j.lease_expires_at,
         EXISTS(SELECT 1 FROM public.stories s WHERE s.media_id=m.id) AS attached
  FROM public.story_video_uploads u
  JOIN public.media_assets m ON m.id=u.media_id
  LEFT JOIN public.media_safety_jobs j ON j.media_id=m.id
  WHERE m.media_type='video' AND m.purpose='story'
)
SELECT COUNT(*)::int AS upload_rows,
  COUNT(*) FILTER(WHERE NOT attached)::int AS unattached,
  COUNT(*) FILTER(WHERE NOT attached AND public_delivery_status='pending'
    AND created_at < NOW()-INTERVAL '48 hours')::int AS pending_48h,
  COUNT(*) FILTER(WHERE NOT attached AND public_delivery_status='approved'
    AND created_at < NOW()-INTERVAL '30 days')::int AS approved_unused_30d,
  COUNT(*) FILTER(WHERE NOT attached AND public_delivery_status IN ('rejected','revoked')
    AND created_at < NOW()-INTERVAL '30 days')::int AS denied_unused_30d,
  COUNT(*) FILTER(WHERE job_status='processing'
    AND lease_expires_at < NOW())::int AS expired_worker_leases,
  COUNT(*) FILTER(WHERE deleted_at IS NOT NULL OR media_status<>'ready')::int AS nonready_media
FROM sampled`;

async function main() {
  const base = path.resolve(__dirname, "..");
  const dotenv = require("dotenv");
  dotenv.config({ path: path.join(base, ".env.test"), override: true, quiet: true });
  const expected = { NODE_ENV: "test", DB_NAME: "socialapp_test",
    DB_HOST: "/var/run/postgresql", DB_USER: "samman" };
  for (const [name, value] of Object.entries(expected)) {
    if (process.env[name] !== value) throw new Error("Unsafe audit environment: " + name);
  }
  if (process.env.R2_ACCESS_KEY_ID || process.env.R2_SECRET_ACCESS_KEY ||
      process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE === "1") {
    throw new Error("Live cloud credentials or deletion flags not permitted");
  }
  const { Client } = require("pg");
  const client = new Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 5432),
    database: process.env.DB_NAME, user: process.env.DB_USER, password: process.env.DB_PASSWORD,
    connectionTimeoutMillis: 5000 });
  try {
    await client.connect();
    await client.query("BEGIN READ ONLY");
    await client.query("SET LOCAL statement_timeout = '10000ms'");
    const identity = (await client.query("SELECT current_database() AS db,current_user AS role")).rows[0];
    if (identity.db !== "socialapp_test" || identity.role !== "samman") throw new Error("Unexpected database identity");
    const data = (await client.query(SQL)).rows[0];
    const files = {
      wslTest: await scanLocal("/var/tmp/basubasa-story-video-test"),
      wslDefault: await scanLocal("/var/tmp/basubasa-story-videos")
    };
    console.log("=== BASUBASA STAGE 3G2E — READ-ONLY AUDIT ===");
    console.log("DATABASE METADATA (COUNTS ONLY):", JSON.stringify(data));
    console.log("OLD LOCAL TEMP FILES >=24H (COUNTS ONLY):", JSON.stringify(files));
    console.log("NO OBJECTS DELETED; NO DATABASE WRITES; NO CLOUD R2 REQUESTS");
    console.log("R2 UNTRACKED OBJECT RECONCILIATION: NOT YET IMPLEMENTED");
    console.log("BASUBASA STAGE3G2E ABANDONED UPLOAD AUDIT COMPLETE");
  } finally {
    await client.query("ROLLBACK").catch(() => {});
    await client.end().catch(() => {});
  }
}

if (require.main === module) main().catch(error => {
  console.error("STAGE3G2E AUDIT FAILED:", error.code || error.message);
  process.exitCode = 1;
});
module.exports = { scanDirectory, scanLocal, SQL };
