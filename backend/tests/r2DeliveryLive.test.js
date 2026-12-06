"use strict";

require("dotenv").config({ quiet: true });

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const sharp = require("sharp");
const express = require("express");
const pool = require("../db");
const r2 = require("../services/r2Storage");

const mediaId = crypto.randomUUID();
const key = `posts/images/${mediaId}.webp`;

const originalQuery = pool.query;
const originalFlag = process.env.BASUBASA_PUBLIC_R2_DELIVERY;

let uploaded = false;
let client = null;
let transactionOpen = false;
let server = null;
let passed = false;

(async () => {
    try {
        const accounts = await pool.query(`
            SELECT a.id
            FROM accounts a
            JOIN normal_profiles np ON np.account_id = a.id
            WHERE a.status = 'active'
            LIMIT 1
        `);

        if (!accounts.rowCount) {
            console.log("SKIPPED: No active normal-profile account");
            return;
        }

        const ownerId = accounts.rows[0].id;

        const buffer = await sharp({
            create: {
                width: 2,
                height: 2,
                channels: 4,
                background: {
                    r: 42, g: 127, b: 219, alpha: 1
                }
            }
        }).webp().toBuffer();

        uploaded = true;

        await r2.uploadBuffer({
            kind: "images",
            key,
            buffer,
            contentType: "image/webp"
        });

        const remote = await r2.headObject({
            kind: "images",
            key
        });

        assert.equal(
            Number(remote.ContentLength),
            buffer.length
        );

        console.log("REAL PRIVATE R2 UPLOAD: PASSED");

        client = await pool.connect();
        await client.query("BEGIN");
        transactionOpen = true;

        await client.query(`
            INSERT INTO media_assets (
                id, owner_account_id,
                storage_provider, object_key,
                media_type, purpose, mime_type,
                size_bytes, width, height,
                status, public_delivery_status
            ) VALUES (
                $1, $2, 'r2', $3,
                'image', 'post', 'image/webp',
                $4, 2, 2, 'ready', 'pending'
            )
        `, [mediaId, ownerId, key, buffer.length]);

        await client.query(`
            INSERT INTO posts (
                id, account_id, content,
                media_id, media_url
            )
            VALUES ($1, $2, $3, $4, $5)
        `, [
            crypto.randomUUID(),
            ownerId,
            "Temporary private R2 delivery test",
            mediaId,
            `https://basubasa.com/api/media/public/${mediaId}`
        ]);

        // Only this test process sees the uncommitted data.
        pool.query = client.query.bind(client);

        // Enables public delivery ONLY in this test process.
        process.env.BASUBASA_PUBLIC_R2_DELIVERY = "1";

        const app = express();

        app.use(
            "/api/media",
            require("../routes/media")
        );

        server = await new Promise((resolve, reject) => {
            const s = app.listen(
                0,
                "127.0.0.1",
                () => resolve(s)
            );
            s.once("error", reject);
        });

        const url =
            `http://127.0.0.1:${server.address().port}` +
            `/api/media/public/${mediaId}`;

        const check = () => fetch(url, {
            redirect: "manual",
            signal: AbortSignal.timeout(15000)
        });

        // Pending: no public access.
        let response = await check();
        assert.equal(response.status, 404);
        console.log("PENDING R2 MEDIA DENIED: PASSED");

        // Simulate approved moderation state in the test DB.
        await client.query(`
            UPDATE media_assets
            SET public_delivery_status = 'approved',
                public_delivery_approved_at = NOW()
            WHERE id = $1
        `, [mediaId]);

        response = await check();
        assert.equal(response.status, 302);

        const signedUrl =
            response.headers.get("location");

        assert.ok(signedUrl?.startsWith("https://"));

        const imageResponse = await fetch(signedUrl, {
            signal: AbortSignal.timeout(20000)
        });

        assert.equal(imageResponse.status, 200);

        assert.deepEqual(
            Buffer.from(await imageResponse.arrayBuffer()),
            buffer
        );

        console.log("APPROVED R2 SIGNED GET: PASSED");

        // Revoke approval.
        await client.query(`
            UPDATE media_assets
            SET public_delivery_status = 'revoked',
                public_delivery_approved_at = NULL
            WHERE id = $1
        `, [mediaId]);

        response = await check();
        assert.equal(response.status, 404);

        console.log("REVOKED R2 MEDIA DENIED: PASSED");

        // Rejected state must also remain private.
        await client.query(`
            UPDATE media_assets
            SET public_delivery_status = 'rejected'
            WHERE id = $1
        `, [mediaId]);

        response = await check();
        assert.equal(response.status, 404);

        console.log("REJECTED R2 MEDIA DENIED: PASSED");

        passed = true;

    } catch (error) {
        console.error(
            "LIVE DELIVERY TEST FAILED:",
            error.message
        );
        process.exitCode = 1;

    } finally {
        pool.query = originalQuery;

        if (originalFlag === undefined) {
            delete process.env.BASUBASA_PUBLIC_R2_DELIVERY;
        } else {
            process.env.BASUBASA_PUBLIC_R2_DELIVERY =
                originalFlag;
        }

        if (server) {
            await new Promise(resolve =>
                server.close(resolve)
            );
        }

        if (client) {
            try {
                if (transactionOpen) {
                    await client.query("ROLLBACK");
                    console.log(
                        "DATABASE FIXTURE ROLLED BACK: PASSED"
                    );
                }
            } catch (error) {
                console.error(
                    "ROLLBACK ERROR:",
                    error.message
                );
                process.exitCode = 1;
            } finally {
                client.release();
            }
        }

        if (uploaded) {
            try {
                await r2.deleteObject({
                    kind: "images",
                    key
                });

                console.log(
                    "TEST R2 OBJECT DELETED: PASSED"
                );
            } catch (error) {
                console.error(
                    "R2 CLEANUP ERROR:",
                    error.message,
                    "object key:",
                    key
                );
                process.exitCode = 1;
            }
        }

        await pool.end();

        if (passed && !process.exitCode) {
            console.log(
                "BASUBASA REAL R2 DELIVERY TEST: PASSED"
            );
        }
    }
})();
