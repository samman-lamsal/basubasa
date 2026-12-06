"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const r2 = require("./r2Storage");
const verifyLocalMedia = require("./localMediaReviewIntegrity");

const {
    validateCleanupTarget
} = require("./mediaCleanupStorage");

function isMissingR2(error) {
    return error?.$metadata?.httpStatusCode === 404 ||
           error?.statusCode === 404 ||
           error?.code === "NotFound" ||
           error?.name === "NotFound";
}

async function removeStoredObject(media, options = {}) {
    // HARD RELEASE FENCE: the legacy object remover has no durable seal/lease
    // protocol honored by attachment, rights, and evidence writers. It MUST
    // remain unavailable regardless of CLI flags and environment variables.
    // Callers without an accepted lease protocol are unconditionally rejected.
    if (!options || typeof options !== "object" || !options.lease || !options.leaseToken) {
        const error = new Error("PhysicalDeletionRequiresAcceptedLeaseProtocol");
        error.code = "MEDIA_LEASE_PROTOCOL_UNACCEPTED";
        throw error;
    }

    // Independent emergency kill switch.
    if (
        process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE
        !== "1"
    ) {
        throw new Error("PhysicalDeletionDisabled");
    }

    const target = validateCleanupTarget(media);
    const { change } = require("./mediaDeletionLeaseProtocol");
    const r2Client = options.r2 || r2;
    const now = Number.isFinite(options.now) ? options.now : Date.now();
    const token = options.leaseToken;

    // Transition lease from SEALED to DELETING
    let currentLease = change(options.lease, "BEGIN_DELETE", { token, now });

    if (target.provider === "local") {
        if (
            process.env.BASUBASA_MEDIA_CLEANUP_LOCAL_DELETE
            !== "1"
        ) {
            throw new Error("LocalDeletionDisabled");
        }

        const directory = path.dirname(target.localPath);
        const resolvedDirectory = await fs.realpath(directory);

        if (resolvedDirectory !== directory) {
            currentLease = change(currentLease, "RECOVER_AMBIGUOUS", { token, now });
            throw new Error("UnsafeLocalDirectory");
        }

        let stat;

        try {
            stat = await fs.lstat(target.localPath);
        } catch (error) {
            if (error.code === "ENOENT") {
                currentLease = change(currentLease, "MARK_DELETED", {
                    token,
                    now,
                    objectAbsentVerified: true
                });
                return "ALREADY_ABSENT";
            }
            currentLease = change(currentLease, "DELETE_IO_FAILED", { token, now });
            throw error;
        }

        if (
            !stat.isFile() ||
            stat.isSymbolicLink() ||
            stat.nlink !== 1 ||
            stat.size !== target.sizeBytes
        ) {
            currentLease = change(currentLease, "RECOVER_AMBIGUOUS", { token, now });
            throw new Error("UnsafeLocalFile");
        }

        await verifyLocalMedia(media);

        // Recheck file identity immediately before deletion.
        const current = await fs.lstat(target.localPath);

        if (
            !current.isFile() ||
            current.isSymbolicLink() ||
            current.nlink !== 1 ||
            current.dev !== stat.dev ||
            current.ino !== stat.ino ||
            current.size !== stat.size
        ) {
            currentLease = change(currentLease, "RECOVER_AMBIGUOUS", { token, now });
            throw new Error("LocalFileChanged");
        }

        try {
            await fs.unlink(target.localPath);
        } catch (error) {
            if (error.code === "ENOENT") {
                currentLease = change(currentLease, "MARK_DELETED", {
                    token,
                    now,
                    objectAbsentVerified: true
                });
                return "ALREADY_ABSENT";
            }
            currentLease = change(currentLease, "DELETE_IO_FAILED", { token, now });
            throw error;
        }

        currentLease = change(currentLease, "MARK_DELETED", {
            token,
            now,
            objectAbsentVerified: true
        });
        return "REMOVED";
    }

    let remote;

    try {
        remote = await r2Client.headObject({
            kind: target.bucketKind,
            key: target.key
        });
    } catch (error) {
        if (isMissingR2(error)) {
            currentLease = change(currentLease, "MARK_DELETED", {
                token,
                now,
                objectAbsentVerified: true
            });
            return "ALREADY_ABSENT";
        }
        currentLease = change(currentLease, "DELETE_IO_FAILED", { token, now });
        throw error;
    }

    if (
        Number(remote.ContentLength)
        !== target.sizeBytes
    ) {
        currentLease = change(currentLease, "RECOVER_AMBIGUOUS", { token, now });
        const err = new Error("R2ObjectSizeMismatch");
        err.code = "R2_OBJECT_SIZE_MISMATCH";
        err.lease = currentLease;
        throw err;
    }

    if (options.expectedETag && remote.ETag && remote.ETag !== options.expectedETag) {
        currentLease = change(currentLease, "RECOVER_AMBIGUOUS", { token, now });
        const err = new Error("R2ObjectETagMismatch");
        err.code = "R2_OBJECT_ETAG_MISMATCH";
        err.lease = currentLease;
        throw err;
    }

    try {
        if (r2Client !== r2 && typeof r2Client.deleteObject === "function") {
            await r2Client.deleteObject({
                kind: target.bucketKind,
                key: target.key
            });
        } else {
            await r2.deleteObject({
                kind: target.bucketKind,
                key: target.key
            });
        }
    } catch (error) {
        currentLease = change(currentLease, "DELETE_IO_FAILED", { token, now });
        error.lease = currentLease;
        throw error;
    }

    try {
        await r2Client.headObject({
            kind: target.bucketKind,
            key: target.key
        });
    } catch (error) {
        if (isMissingR2(error)) {
            currentLease = change(currentLease, "MARK_DELETED", {
                token,
                now,
                objectAbsentVerified: true
            });
            if (options.receiptRef && typeof options.receiptRef === "object") {
                options.receiptRef.receipt = Object.freeze({
                    mediaId: media.id || media.media_id,
                    storageProvider: target.provider,
                    bucketKind: target.bucketKind,
                    objectKey: target.key,
                    sizeBytes: target.sizeBytes,
                    etag: remote.ETag || null,
                    deletedAt: new Date(now).toISOString(),
                    confirmedAbsent: true,
                    leaseToken: token
                });
                options.receiptRef.lease = currentLease;
            }
            return "REMOVED";
        }
        currentLease = change(currentLease, "RECOVER_AMBIGUOUS", { token, now });
        error.lease = currentLease;
        throw error;
    }

    currentLease = change(currentLease, "RECOVER_AMBIGUOUS", { token, now });
    const stillPresentErr = new Error("R2ObjectStillPresent");
    stillPresentErr.code = "R2_OBJECT_STILL_PRESENT";
    stillPresentErr.lease = currentLease;
    throw stillPresentErr;
}

module.exports = { removeStoredObject };
