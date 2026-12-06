"use strict";

require("dotenv").config({ quiet: true });

process.env.NODE_ENV = "test";
process.env.BASUBASA_R2_FIRST = "1";
delete process.env.BASUBASA_PUBLIC_R2_DELIVERY;

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const pool = require("../db");
const r2 = require("../services/r2Storage");

const originalConnect = pool.connect;
const originalQuery = pool.query;
const originalUpload = r2.uploadFile;

const attempted = new Map();

let tx;
let tempDir;
let inputPath;
let passed = false;
let rollbackOK = false;
let cleanOK = true;

(async () => {
  try {
    tx = await pool.connect();
    await tx.query("BEGIN");

    const owner = await tx.query(`
      SELECT a.id
      FROM accounts a
      JOIN normal_profiles p
        ON p.account_id = a.id
      WHERE a.status = 'active'
        AND a.account_type = 'normal'
      LIMIT 1
    `);

    assert.ok(
      owner.rowCount,
      "No active normal account available"
    );

    tempDir = await fs.mkdtemp(
      "/var/tmp/basubasa-reel-test-"
    );

    inputPath = path.join(tempDir, "input.mp4");

    execFileSync("ffmpeg", [
      "-y", "-hide_banner", "-loglevel", "error",
      "-f", "lavfi",
      "-i", "color=c=blue:s=180x320:r=15",
      "-f", "lavfi",
      "-i", "anullsrc=channel_layout=stereo:sample_rate=44100",
      "-t", "1",
      "-c:v", "libx264",
      "-preset", "ultrafast",
      "-pix_fmt", "yuv420p",
      "-c:a", "aac",
      inputPath
    ], { timeout: 60000 });

    r2.uploadFile = async options => {
      assert.equal(options.kind, "reels");

      assert.match(
        options.key,
        /^reels\/(videos|thumbnails)\/[0-9a-f-]{36}\.(mp4|webp)$/i
      );

      attempted.set(options.key, options.kind);
      return originalUpload(options);
    };

    const wrappedClient = {
      async query(sql, params) {
        const command = String(sql).trim().toUpperCase();

        if (command === "BEGIN") {
          return tx.query("SAVEPOINT basubasa_reel_upload");
        }

        if (command === "COMMIT") {
          return tx.query(
            "RELEASE SAVEPOINT basubasa_reel_upload"
          );
        }

        if (command === "ROLLBACK") {
          await tx.query(
            "ROLLBACK TO SAVEPOINT basubasa_reel_upload"
          );
          return tx.query(
            "RELEASE SAVEPOINT basubasa_reel_upload"
          );
        }

        return tx.query(sql, params);
      },
      release() {}
    };

    pool.connect = async () => wrappedClient;
    pool.query = tx.query.bind(tx);

    const router = require("../routes/reels");

    const uploadRoute = router.stack.find(
      x => x.route?.path === "/upload"
    );

    assert.ok(uploadRoute, "Reel upload route missing");

    const handler = uploadRoute.route.stack.at(-1).handle;

    const res = {
      code: 200,
      body: null,

      status(code) {
        this.code = code;
        return this;
      },

      json(body) {
        this.body = body;
        return this;
      }
    };

    await handler({
      user: {
        id: owner.rows[0].id,
        accountType: "normal"
      },
      body: {
        caption: "Temporary R2 integration test"
      },
      file: {
        path: inputPath
      }
    }, res);

    assert.equal(
      res.code,
      201,
      JSON.stringify(res.body)
    );

    const videoId = res.body.reel.video.mediaId;
    const thumbId = res.body.reel.thumbnail.mediaId;

    const rows = await tx.query(`
      SELECT id, object_key, storage_provider,
             public_delivery_status, status,
             size_bytes, mime_type
      FROM media_assets
      WHERE id = ANY($1::uuid[])
    `, [[videoId, thumbId]]);

    assert.equal(rows.rowCount, 2);

    for (const row of rows.rows) {
      assert.equal(row.storage_provider, "r2");
      assert.equal(row.public_delivery_status, "pending");
      assert.equal(row.status, "ready");

      const remote = await r2.headObject({
        kind: "reels",
        key: row.object_key
      });

      assert.equal(
        Number(remote.ContentLength),
        Number(row.size_bytes)
      );
    }

    assert.ok(
      attempted.size >= 2,
      "Both R2 uploads were not observed"
    );

    assert.match(
      res.body.reel.video.url,
      /\/api\/media\/public\//
    );

    assert.match(
      res.body.reel.thumbnail.url,
      /\/api\/media\/public\//
    );

    const video = rows.rows.find(
      row => row.id === videoId
    );

    assert.ok(
      video && Number(video.size_bytes) < 50000000
    );

    console.log(
      "REAL R2 VIDEO + THUMBNAIL UPLOADS: PASSED"
    );

    console.log("TWO PENDING MEDIA RECORDS: PASSED");
    console.log("R2 OBJECT VERIFICATION: PASSED");
    console.log("VIDEO UNDER 50 MB: PASSED");
    console.log("R2 MEDIA URL RESPONSES: PASSED");

    for (const row of rows.rows) {
      await assert.rejects(
        fs.stat(path.join(
          "/var/tmp/basubasa-media-test",
          row.object_key
        )),
        { code: "ENOENT" }
      );
    }

    console.log("PROCESSED VPS FILE CLEANUP: PASSED");

    await assert.rejects(
      fs.stat(inputPath),
      { code: "ENOENT" }
    );

    console.log("RAW VIDEO TEMP FILE CLEANUP: PASSED");

    passed = true;

  } catch (error) {
    console.error("REEL TEST FAILED:", error.message);
    process.exitCode = 1;

  } finally {
    pool.connect = originalConnect;
    pool.query = originalQuery;
    r2.uploadFile = originalUpload;

    if (tx) {
      try {
        await tx.query("ROLLBACK");
        rollbackOK = true;

        console.log(
          "DATABASE TRANSACTION ROLLED BACK: PASSED"
        );

      } catch (error) {
        console.error(
          "DATABASE ROLLBACK FAILED:",
          error.message
        );

        process.exitCode = 1;

      } finally {
        tx.release();
      }
    }

    if (rollbackOK) {
      try {
        const refs = await pool.query(
          `SELECT COUNT(*)::int AS n
           FROM media_assets
           WHERE object_key = ANY($1::text[])`,
          [[...attempted.keys()]]
        );

        assert.equal(
          refs.rows[0].n,
          0,
          "Cloud objects still referenced"
        );

      } catch (error) {
        rollbackOK = false;

        console.error(
          "CLEANUP SAFETY CHECK FAILED:",
          error.message
        );

        process.exitCode = 1;
      }
    }

    if (rollbackOK) {
      for (const [key, kind] of attempted) {
        try {
          await r2.deleteObject({ kind, key });

        } catch (error) {
          cleanOK = false;

          console.error(
            "R2 CLEANUP FAILED:",
            key,
            error.message
          );

          process.exitCode = 1;
        }
      }

      if (cleanOK) {
        console.log("TEST R2 OBJECT CLEANUP: PASSED");
      }

    } else if (attempted.size) {
      console.error(
        "Cloud objects retained for safety:",
        [...attempted.keys()]
      );
    }

    if (tempDir) {
      await fs.rm(tempDir, {
        recursive: true,
        force: true
      });
    }

    await pool.end();

    if (
      passed &&
      rollbackOK &&
      cleanOK &&
      !process.exitCode
    ) {
      console.log(
        "BASUBASA REAL R2-FIRST REEL HANDLER: PASSED"
      );
    }
  }
})();
