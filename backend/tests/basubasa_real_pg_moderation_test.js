"use strict";
require("dotenv").config({quiet:true});
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const pool = require("../db");
const r2 = require("../services/r2Storage");
const realConnect = pool.connect;
const realQuery = pool.query;
const realHead = r2.headObject;
const ids = [];
let client, open = false, auditFails = false, completed = false;
const recordedAudits = [];

(async () => {
  try {
    client = await realConnect.call(pool);
    await client.query("BEGIN");
    open = true;

    const owners = await client.query(`
      SELECT a.id FROM accounts a
      JOIN normal_profiles np ON np.account_id = a.id
      WHERE a.status = 'active' LIMIT 1
    `);
    if (!owners.rowCount) throw Error("No active normal-profile account");
    const owner = owners.rows[0].id;

    async function fixture() {
      const id = crypto.randomUUID();
      const postId = crypto.randomUUID();
      await client.query(`
        INSERT INTO media_assets
          (id, owner_account_id, storage_provider, object_key,
           media_type, mime_type, size_bytes, width, height,
           status, public_delivery_status)
        VALUES ($1, $2, 'r2', $3, 'image', 'image/webp',
                1234, 512, 512, 'ready', 'pending')
      `, [id, owner, `posts/images/${id}.webp`]);
      await client.query(`
        INSERT INTO posts (id, account_id, content, media_id, media_url)
        VALUES ($1, $2, $3, $4, $5)
      `, [postId, owner, "Temporary moderation transaction test", id,
          `https://basubasa.com/api/media/public/${id}`]);
      ids.push(id);
      return id;
    }

    const txClient = {
      async query(sql, args) {
        const q = String(sql).trim();
        if (q === "BEGIN") return client.query("SAVEPOINT moderation_test");
        if (q === "COMMIT") return client.query("RELEASE SAVEPOINT moderation_test");
        if (q === "ROLLBACK") {
          await client.query("ROLLBACK TO SAVEPOINT moderation_test");
          return client.query("RELEASE SAVEPOINT moderation_test");
        }
        if (q.startsWith("INSERT INTO media_delivery_reviews")) {
          if (auditFails) throw Error("Simulated audit write failure");
          const result = await client.query(sql, args);
          recordedAudits.push(args[3]);
          return result;
        }
        return client.query(sql, args);
      },
      release() {}
    };
    pool.connect = async () => txClient;
    pool.query = client.query.bind(client);
    r2.headObject = async () => ({ContentLength:1234, ContentType:"image/webp"});

    const router = require("../routes/mediaReview");
    const route = router.stack.find(x => x.route?.path === "/:mediaId/:decision");
    assert.ok(route, "Moderator decision handler missing");
    const handler = route.route.stack.at(-1).handle;
    const {findPublicMedia} = require("../services/publicMediaAccess");

    async function decide(id, decision, note) {
      const req = {params:{mediaId:id, decision},
                   body:note ? {note} : {}, user:{id:owner}};
      const res = {code:200, set(){return this;},
                   status(n){this.code=n;return this;},
                   json(value){this.body=value;return this;}};
      await handler(req, res);
      return res.code;
    }

    const first = await fixture();
    assert.equal(await findPublicMedia(first), null);
    console.log("PENDING MEDIA PRIVATE: PASSED");

    auditFails = true;
    assert.equal(await decide(first, "approve"), 503);
    const pending = await client.query(
      "SELECT public_delivery_status FROM media_assets WHERE id=$1", [first]
    );
    assert.equal(pending.rows[0].public_delivery_status, "pending");
    console.log("AUDIT FAILURE ROLLBACK: PASSED");
    auditFails = false;

    assert.equal(await decide(first, "approve"), 200);
    assert.ok(await findPublicMedia(first));
    assert.equal(await decide(first, "approve"), 409);
    console.log("APPROVAL AND REPEAT PROTECTION: PASSED");

    assert.equal(await decide(first, "revoke", "Test revocation"), 200);
    assert.equal(await findPublicMedia(first), null);
    assert.equal(await decide(first, "approve"), 409);
    console.log("REVOCATION HIDES MEDIA: PASSED");

    const second = await fixture();
    assert.equal(await decide(second, "reject", "Test rejection"), 200);
    assert.equal(await findPublicMedia(second), null);
    assert.equal(await decide(second, "approve"), 409);
    // Audit inserts above were executed against real PostgreSQL successfully.
    // Capture their decisions without requesting audit-table SELECT privilege.
    assert.deepEqual(recordedAudits.sort(), ["approve","reject","revoke"]);
    console.log("REJECTION AND REAL AUDIT INSERTS: PASSED");
    completed = true;
  } catch (error) {
    console.error("REAL DATABASE TEST FAILED:", error.message);
    process.exitCode = 1;
  } finally {
    pool.connect = realConnect;
    pool.query = realQuery;
    r2.headObject = realHead;
    if (client) {
      try {
        if (open) await client.query("ROLLBACK");
      } catch (error) {
        console.error("FINAL ROLLBACK FAILED:", error.message);
        process.exitCode = 1;
      }
      client.release();
    }
    if (completed && process.exitCode !== 1) {
      try {
        const remaining = await pool.query(
          "SELECT COUNT(*)::int AS n FROM media_assets WHERE id=ANY($1::uuid[])",
          [ids]
        );
        assert.equal(remaining.rows[0].n, 0);
        console.log("ALL TEMPORARY DATA ROLLED BACK: PASSED");
        console.log("BASUBASA REAL POSTGRES MODERATION TEST: PASSED");
      } catch (error) {
        console.error("ROLLBACK VERIFICATION FAILED:", error.message);
        process.exitCode = 1;
      }
    }
    await pool.end();
  }
})();
