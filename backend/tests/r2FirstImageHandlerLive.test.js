"use strict";

require("dotenv").config({ quiet: true });

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const sharp = require("sharp");
const pool = require("../db");
const r2 = require("../services/r2Storage");
const helper = require("../services/r2FirstMedia");

const originalUpload = helper.uploadVerified;
const originalQuery = pool.query;

// Applies only to this temporary Node process.
process.env.NODE_ENV = "test";
process.env.BASUBASA_R2_FIRST = "1";
delete process.env.BASUBASA_PUBLIC_R2_DELIVERY;

let client;
let objectKey;
let passed = false;
let rollbackOK = false;
let cleanupOK = false;

(async () => {
  try {
    client = await pool.connect();
    await client.query("BEGIN");

    const owners = await client.query(`
      SELECT a.id
      FROM accounts a
      JOIN normal_profiles p ON p.account_id = a.id
      WHERE a.status = 'active'
      LIMIT 1
    `);

    assert.ok(owners.rowCount, "No active account available");

    // Remember the test object's key for cleanup.
    helper.uploadVerified = async options => {
      objectKey = options.key;
      return originalUpload(options);
    };

    const router = require("../routes/media");

    const layer = router.stack.find(
      x => x.route?.path === "/image"
    );

    assert.ok(layer, "Image upload route missing");

    const handler = layer.route.stack.at(-1).handle;

    const buffer = await sharp({
      create: {
        width: 3,
        height: 3,
        channels: 3,
        background: { r: 30, g: 100, b: 160 }
      }
    }).webp().toBuffer();

    pool.query = client.query.bind(client);

    const response = {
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
        id: owners.rows[0].id,
        accountType: "normal"
      },
      file: {
        buffer,
        mimetype: "image/webp"
      }
    }, response);

    assert.equal(
      response.code,
      201,
      response.body?.error || "Upload failed"
    );

    const mediaId = response.body.media.id;

    const result = await client.query(`
      SELECT storage_provider,
             object_key,
             public_delivery_status,
             status,
             size_bytes
      FROM media_assets
      WHERE id = $1
    `, [mediaId]);

    assert.equal(result.rowCount, 1);

    const row = result.rows[0];
    objectKey = row.object_key;

    assert.equal(row.storage_provider, "r2");
    assert.equal(row.public_delivery_status, "pending");
    assert.equal(row.status, "ready");

    const remote = await r2.headObject({
      kind: "images",
      key: objectKey
    });

    assert.equal(
      Number(remote.ContentLength),
      Number(row.size_bytes)
    );

    const temporaryFile = path.join(
      "/var/tmp/basubasa-media-test",
      objectKey
    );

    await assert.rejects(
      fs.stat(temporaryFile),
      { code: "ENOENT" }
    );

    console.log("REAL R2-FIRST IMAGE UPLOAD: PASSED");
    console.log("DATABASE STORAGE PROVIDER: PASSED");
    console.log("PENDING MODERATION STATUS: PASSED");
    console.log("REMOTE OBJECT SIZE: PASSED");
    console.log("TEMPORARY LOCAL FILE CLEANUP: PASSED");

    passed = true;

  } catch (error) {
    console.error("IMAGE UPLOAD TEST FAILED:", error.message);
    process.exitCode = 1;

  } finally {
    pool.query = originalQuery;
    helper.uploadVerified = originalUpload;

    if (client) {
      try {
        await client.query("ROLLBACK");
        rollbackOK = true;
        console.log("DATABASE ROLLBACK: PASSED");
      } catch (error) {
        console.error("ROLLBACK FAILED:", error.message);
        process.exitCode = 1;
      } finally {
        client.release();
      }
    }

    if (objectKey) {
      try {
        await r2.deleteObject({
          kind: "images",
          key: objectKey
        });
        cleanupOK = true;
        console.log("TEST R2 OBJECT DELETED: PASSED");
      } catch (error) {
        console.error(
          "R2 CLEANUP FAILED:",
          error.message,
          "Key:",
          objectKey
        );
        process.exitCode = 1;
      }
    }

    await pool.end();

    if (passed && rollbackOK && cleanupOK && !process.exitCode) {
      console.log(
        "BASUBASA R2-FIRST IMAGE HANDLER: PASSED"
      );
    }
  }
})();
