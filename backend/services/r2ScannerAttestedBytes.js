"use strict";

const crypto = require("node:crypto");
const { reviewMediaStorageBinding } = require("./reviewMediaStorageBinding");

const MAX_BYTES = Object.freeze({ images: 8_000_000, reels: 50_000_000 });
const SHA = /^[a-f0-9]{64}$/;
const ETAG = /^"[^"\x00-\x1f\x7f]+"$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const readers = new WeakSet();

function refuse(code = "R2_SCANNER_CONTENT_NOT_ATTESTED") {
    const error = new Error("Private scanner content is not attested");
    error.code = code;
    return error;
}

/**
 * Creates an isolated receipt reader bound to the NOLOGIN basubasa_r2_scan_receipt_reader role.
 *
 * Security properties:
 * 1. Dedicated login must acquire the NOLOGIN role only within a READ ONLY transaction via SET LOCAL ROLE.
 * 2. Role and login permissions in pg_catalog.pg_roles are strictly validated (no superuser, no bypassrls).
 * 3. Only the exact columns needed for attestation are retrieved from the upload journal.
 * 4. Client is released with discard on ANY error to prevent connection state leakage.
 */
function makeRestrictedReceiptReader({
    workerPool,
    webPool,
    expectedRole = "basubasa_r2_scan_receipt_reader",
    expectedLogin = "basubasa_r2_scan_receipt_login"
} = {}) {
    if (!workerPool || typeof workerPool.connect !== "function" ||
        !webPool || workerPool === webPool ||
        expectedRole !== "basubasa_r2_scan_receipt_reader" ||
        expectedLogin !== "basubasa_r2_scan_receipt_login") {
        throw refuse("R2_SCANNER_RECEIPT_ROLE_REQUIRED");
    }

    const reader = Object.freeze({
        async read(mediaId) {
            if (typeof mediaId !== "string" || !UUID.test(mediaId)) {
                throw refuse();
            }

            let client;
            try {
                client = await workerPool.connect();
                if (!client || typeof client.query !== "function" || typeof client.release !== "function") {
                    throw refuse("R2_SCANNER_RECEIPT_ROLE_REQUIRED");
                }

                await client.query("BEGIN READ ONLY");
                await client.query("SET LOCAL ROLE basubasa_r2_scan_receipt_reader");

                const role = await client.query(`
                    SELECT current_user AS role, session_user AS login,
                           current_setting('transaction_read_only') AS read_only,
                           rolsuper, rolcreatedb, rolcreaterole, rolreplication,
                           rolbypassrls, rolcanlogin
                    FROM pg_catalog.pg_roles
                    WHERE rolname = current_user
                `);

                const r = role?.rows?.[0];
                if (role?.rowCount !== 1 ||
                    r?.role !== expectedRole ||
                    r?.login !== expectedLogin ||
                    r.read_only !== "on" ||
                    r.rolsuper !== false ||
                    r.rolcreatedb !== false ||
                    r.rolcreaterole !== false ||
                    r.rolreplication !== false ||
                    r.rolbypassrls !== false ||
                    r.rolcanlogin !== false) {
                    throw refuse("R2_SCANNER_RECEIPT_ROLE_REQUIRED");
                }

                const result = await client.query(`
                    SELECT media_id::text, owner_account_id::text,
                           bucket_kind, object_key, expected_bytes,
                           expected_sha256, content_type, observed_etag
                    FROM public.basubasa_r2_upload_attempts_review_v1
                    WHERE media_id = $1::uuid AND state = 'attached'
                `, [mediaId]);

                if (result?.rowCount !== 1) {
                    throw refuse();
                }

                await client.query("COMMIT");
                client.release();
                return result.rows[0];

            } catch (err) {
                if (client && typeof client.release === "function") {
                    try {
                        client.release(err instanceof Error ? err : refuse());
                    } catch (_) {
                        // fail closed
                    }
                }
                throw err;
            }
        }
    });

    readers.add(reader);
    return reader;
}

function goodResponse(meta, bytes, type, etag) {
    return meta &&
        Number(meta.ContentLength) === bytes &&
        meta.ContentType === type &&
        meta.ETag === etag;
}

/**
 * Reads and cryptographically verifies R2 object bytes for an image or video safety scan.
 *
 * Attestation guarantees:
 * 1. Storage binding verified against canonical bucket/key naming rules.
 * 2. MIME type, purpose, and size verified within strict scannable limits.
 * 3. Journal receipt matched against media identity, owner, expected SHA-256, and observed ETag.
 * 4. Pre-read HEAD verifies object existence and ETag consistency.
 * 5. Conditional GET with If-Match ensures no in-flight object modification.
 * 6. Strict stream bounds: aborts immediately if bytes exceed expected length or max allowance.
 * 7. Exact SHA-256 content verification: computed digest must equal the journal receipt.
 * 8. Post-read HEAD detects TOCTOU replacement between initial inspection and download completion.
 */
async function readAttestedR2BytesForScan({ media, receiptReader, r2 } = {}) {
    if (!readers.has(receiptReader) || !media || media.storage_provider !== "r2" ||
        media.status !== "ready" || media.deleted_at !== null ||
        typeof media.owner_account_id !== "string" || !UUID.test(media.owner_account_id) ||
        !UUID.test(media.id || "") || !r2 || typeof r2.headObject !== "function" ||
        typeof r2.getObject !== "function") {
        throw refuse();
    }

    const binding = reviewMediaStorageBinding(media);
    if (!binding || !Object.hasOwn(MAX_BYTES, binding.kind) ||
        !Number.isSafeInteger(Number(media.size_bytes)) ||
        Number(media.size_bytes) < 1 ||
        Number(media.size_bytes) > (media.media_type === "image" ? MAX_BYTES.images : MAX_BYTES.reels) ||
        !((media.media_type === "image" && media.mime_type === "image/webp" &&
           (binding.kind === "images" || (media.purpose === "reel" && binding.kind === "reels"))) ||
          (media.media_type === "video" && media.mime_type === "video/mp4" && binding.kind === "reels"))
    ) {
        throw refuse();
    }

    const bytes = Number(media.size_bytes);
    const proof = await receiptReader.read(media.id);

    if (!proof ||
        proof.media_id !== media.id ||
        proof.owner_account_id !== media.owner_account_id ||
        proof.bucket_kind !== binding.kind ||
        proof.object_key !== binding.key ||
        Number(proof.expected_bytes) !== bytes ||
        proof.content_type !== media.mime_type ||
        !SHA.test(proof.expected_sha256 || "") ||
        !ETAG.test(proof.observed_etag || "")) {
        throw refuse();
    }

    let body;
    try {
        const head = await r2.headObject({ kind: binding.kind, key: binding.key });
        if (!goodResponse(head, bytes, media.mime_type, proof.observed_etag)) {
            throw refuse();
        }

        const response = await r2.getObject({
            kind: binding.kind,
            key: binding.key,
            ifMatch: proof.observed_etag
        });

        if (!goodResponse(response, bytes, media.mime_type, proof.observed_etag)) {
            throw refuse();
        }

        body = response.Body;
        if (!body || typeof body[Symbol.asyncIterator] !== "function") {
            throw refuse();
        }

        const chunks = [];
        const hash = crypto.createHash("sha256");
        let count = 0;

        for await (const chunk of body) {
            if (!Buffer.isBuffer(chunk) && !(chunk instanceof Uint8Array)) {
                throw refuse();
            }
            count += chunk.byteLength;
            if (count > bytes || count > MAX_BYTES[binding.kind]) {
                throw refuse();
            }
            const piece = Buffer.from(chunk);
            hash.update(piece);
            chunks.push(piece);
        }

        if (count !== bytes || hash.digest("hex") !== proof.expected_sha256) {
            throw refuse();
        }

        // Secondary observation detects replacement between first HEAD and completed GET.
        const headAgain = await r2.headObject({ kind: binding.kind, key: binding.key });
        if (!goodResponse(headAgain, bytes, media.mime_type, proof.observed_etag)) {
            throw refuse();
        }

        return Buffer.concat(chunks, count);

    } catch (err) {
        if (err?.code === "R2_SCANNER_CONTENT_NOT_ATTESTED") {
            throw err;
        }
        throw refuse();
    } finally {
        if (body && typeof body.destroy === "function" && !body.destroyed) {
            body.destroy();
        }
    }
}

module.exports = { makeRestrictedReceiptReader, readAttestedR2BytesForScan };

