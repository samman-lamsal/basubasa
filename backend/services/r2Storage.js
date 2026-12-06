"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {refuseLegacyR2Write} = require("./r2LegacyWriterFence");
const {consumeForBufferWrite} = require("./r2JournaledBufferFence");

const {
    S3Client,
    PutObjectCommand,
    HeadObjectCommand,
    GetObjectCommand
} = require("@aws-sdk/client-s3");

const {
    getSignedUrl
} = require("@aws-sdk/s3-request-presigner");

const CONFIG_PATH = path.join(
    __dirname, "..", ".env.r2"
);

let cachedClient = null;
let cachedConfig = null;

function loadConfig() {
    if (cachedConfig) return cachedConfig;

    const raw = fs.readFileSync(CONFIG_PATH, "utf8");
    const values = {};

    for (const line of raw.split(/\r?\n/)) {
        const trimmed = line.trim();

        if (!trimmed || trimmed.startsWith("#")) {
            continue;
        }

        const separator = line.indexOf("=");

        if (separator < 1) {
            throw new Error("Invalid R2 configuration");
        }

        const key = line.slice(0, separator).trim();
        const value = line.slice(separator + 1).trim();

        values[key] = value;
    }

    const config = {
        endpoint: values.R2_ENDPOINT,
        accessKeyId: values.R2_ACCESS_KEY_ID,
        secretAccessKey: values.R2_SECRET_ACCESS_KEY,
        buckets: {
            reels: values.R2_REELS_BUCKET,
            images: values.R2_IMAGES_BUCKET
        }
    };

    if (
        !config.endpoint ||
        !config.accessKeyId ||
        !config.secretAccessKey ||
        !config.buckets.reels ||
        !config.buckets.images
    ) {
        throw new Error("Incomplete R2 configuration");
    }

    const url = new URL(config.endpoint);

    if (
        url.protocol !== "https:" ||
        !/^[a-z0-9-]+\.r2\.cloudflarestorage\.com$/i.test(
            url.hostname
        ) ||
        url.pathname !== "/" ||
        url.search ||
        url.hash
    ) {
        throw new Error("Invalid R2 endpoint");
    }

    cachedConfig = config;
    return config;
}

function getClient() {
    if (!cachedClient) {
        const config = loadConfig();

        cachedClient = new S3Client({
            region: "auto",
            endpoint: config.endpoint,
            credentials: {
                accessKeyId: config.accessKeyId,
                secretAccessKey: config.secretAccessKey
            }
        });
    }

    return cachedClient;
}

function getBucket(kind) {
    const bucket = loadConfig().buckets[kind];

    if (!bucket) {
        throw new Error("Unsupported R2 bucket");
    }

    return bucket;
}

function validateKey(key) {
    if (
        typeof key !== "string" ||
        key.length === 0 ||
        key.length > 512 ||
        !/^[a-zA-Z0-9/_\-.]+$/.test(key) ||
        key.split("/").some(
            part => !part || part === "." || part === ".."
        )
    ) {
        throw new Error("Invalid R2 object key");
    }
}

async function uploadBuffer({
    kind,
    key,
    buffer,
    contentType,
    capability
}) {
    // When the denial-only flag is set, a single-use journal capability is
    // required BEFORE loading credentials or making any remote request.
    consumeForBufferWrite({capability,kind,key,buffer,contentType});
    validateKey(key);

    if (!Buffer.isBuffer(buffer) || !contentType) {
        throw new Error("Invalid upload data");
    }

    await getClient().send(new PutObjectCommand({
        Bucket: getBucket(kind),
        Key: key,
        // R2 evaluates this create-only condition atomically with PutObject.
        // Never overwrite existing media, even if an upload races another
        // writer or a previously ambiguous request ultimately commits.
        IfNoneMatch: "*",
        Body: buffer,
        ContentLength: buffer.length,
        ContentType: contentType
    }));

    return { provider: "r2", key };
}

async function uploadFile({
    kind,
    key,
    filePath,
    contentType
}) {
    // Deny *before* filesystem inspection, credentials, or R2 network I/O.
    // The journal-backed review coordinators use uploadBuffer, not this path.
    refuseLegacyR2Write("r2Storage.uploadFile");
    validateKey(key);

    const stats = await fs.promises.stat(filePath);

    if (!stats.isFile() || !contentType) {
        throw new Error("Invalid media file");
    }

    if (
        kind === "reels" &&
        key.startsWith("reels/videos/") &&
        stats.size >= 50_000_000
    ) {
        throw new Error("Reel exceeds 50 MB limit");
    }

    await getClient().send(new PutObjectCommand({
        Bucket: getBucket(kind),
        Key: key,
        // HEAD-before-PUT is racy; this condition is checked at commit.
        // An existing key must fail with a remote precondition error, never
        // become a replacement object. No environment flag can bypass it.
        IfNoneMatch: "*",
        Body: fs.createReadStream(filePath),
        ContentLength: stats.size,
        ContentType: contentType
    }));

    return {
        provider: "r2",
        key,
        sizeBytes: stats.size
    };
}

async function headObject({ kind, key, abortSignal }) {
    validateKey(key);

    return getClient().send(new HeadObjectCommand({
        Bucket: getBucket(kind),
        Key: key
    }), {abortSignal: abortSignal ?? AbortSignal.timeout(15000)});
}

// Restricted image/avatar attestation: this method only issues an un-ranged
// conditional read. Do not use it as a public media delivery endpoint.
async function getObject({kind,key,ifMatch,abortSignal}) {
    validateKey(key);
    if (typeof ifMatch !== "string" || !ifMatch || ifMatch.length > 256 ||
        /[\x00-\x1f\x7f]/.test(ifMatch)) {
        throw new Error("Valid conditional ETag required");
    }
    return getClient().send(new GetObjectCommand({
        Bucket: getBucket(kind), Key: key, IfMatch: ifMatch
    }), {abortSignal});
}

async function deleteObject(_target) {
    // HARD RELEASE FENCE: this low-level helper is reachable from upload
    // failure cleanup and from old scripts. No caller currently supplies an
    // accepted, version-scoped, crash-recoverable deletion capability.
    // A future accepted worker must use a separately reviewed adapter;
    // do not reactivate this helper via environment configuration.
    const error = new Error("PhysicalDeletionRequiresAcceptedLeaseProtocol");
    error.code = "MEDIA_LEASE_PROTOCOL_UNACCEPTED";
    throw error;
}


async function createSignedReadUrl({
    kind,
    key,
    expiresIn = 60
}) {
    validateKey(key);

    if (
        !Number.isInteger(expiresIn) ||
        expiresIn < 10 ||
        // Signed reads are only used by the isolated scanner pilot. Keep any
        // bearer URL short-lived; user-facing delivery must use an auth proxy.
        expiresIn > 60
    ) {
        throw new Error("Invalid signed URL expiry");
    }

    return getSignedUrl(
        getClient(),
        new GetObjectCommand({
            Bucket: getBucket(kind),
            Key: key,
            ResponseContentDisposition: "inline"
        }),
        { expiresIn }
    );
}


// Authenticated private media proxy: returns a Node.js readable stream,
// NEVER an externally reusable presigned URL.
async function getObjectStream({ kind, key, range }) {
    validateKey(key);
    if (typeof range !== "string" || !/^bytes=\d+-\d+$/.test(range)) {
        throw new Error("A bounded byte range is required");
    }
    return getClient().send(new GetObjectCommand({
        Bucket: getBucket(kind),
        Key: key,
        Range: range
    }));
}

module.exports = {
    uploadBuffer,
    uploadFile,
    headObject,
    getObject,
    deleteObject,
    createSignedReadUrl,
    getObjectStream
};
