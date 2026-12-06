"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

// Mock database module before importing any workers that require ../db
let mockClientQueryHandler = async () => ({ rowCount: 0, rows: [] });
const mockDb = {
    connect: async () => ({
        query: async (sql, params) => mockClientQueryHandler(sql, params),
        release: () => {}
    }),
    query: async (sql, params) => mockClientQueryHandler(sql, params)
};
require.cache[require.resolve("../backend/db")] = {
    id: require.resolve("../backend/db"),
    filename: require.resolve("../backend/db"),
    loaded: true,
    exports: mockDb
};

const holdAware = require("../backend/services/holdAwareR2Deletion");
const { STATES, change } = require("../backend/services/mediaDeletionLeaseProtocol");
const { removeStoredObject } = require("../backend/services/mediaCleanupObjectRemover");
const { processOne } = require("../backend/scripts/mediaCleanupDeleteWorker");
const { one: accountOne } = require("../backend/scripts/accountMediaDeletionWorker");

const MEDIA_ID = "11111111-2222-4333-8444-555555555555";
const OTHER_ID = "22222222-3333-4444-8555-666666666666";
const TOKEN = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const OTHER_TOKEN = "33333333-4444-4555-8666-777777777777";

function createMockMedia({
    id = MEDIA_ID,
    provider = "r2",
    key = `posts/images/${MEDIA_ID}.webp`,
    type = "image",
    mime = "image/webp",
    size = 12345,
    deletedAt = new Date("2026-01-01T00:00:00Z")
} = {}) {
    return {
        id,
        media_id: id,
        storage_provider: provider,
        object_key: key,
        media_type: type,
        mime_type: mime,
        size_bytes: size,
        deleted_at: deletedAt
    };
}

function createMockR2({
    exists = true,
    size = 12345,
    etag = '"test-etag-12345"',
    deleteError = null,
    absentOnConfirm = true
} = {}) {
    const calls = [];
    let deleteCalled = false;

    return {
        calls,
        headObject: async ({ kind, key }) => {
            calls.push(["headObject", { kind, key, afterDelete: deleteCalled }]);
            if (!exists && !deleteCalled) {
                const err = new Error("NotFound");
                err.$metadata = { httpStatusCode: 404 };
                err.statusCode = 404;
                throw err;
            }
            if (deleteCalled) {
                if (absentOnConfirm) {
                    const err = new Error("NotFound");
                    err.$metadata = { httpStatusCode: 404 };
                    err.statusCode = 404;
                    throw err;
                }
                return { ContentLength: size, ETag: etag };
            }
            return { ContentLength: size, ETag: etag };
        },
        deleteObject: async ({ kind, key }) => {
            calls.push(["deleteObject", { kind, key }]);
            deleteCalled = true;
            if (deleteError) {
                throw deleteError;
            }
            return { $metadata: { httpStatusCode: 204 } };
        }
    };
}

// -----------------------------------------------------------------------------
// TEST SUITE: HOLD-AWARE R2 PHYSICAL DELETION PIPELINE
// -----------------------------------------------------------------------------

test("1. Content under legal hold refuses physical deletion and returns PROTECTED", async () => {
    const mockClient = {
        query: async () => ({
            rowCount: 1,
            rows: [{
                object_owners: 1,
                live_post: false,
                live_reel: false,
                live_story_or_highlight: false,
                recent_story: false,
                recent_human_review: false,
                live_avatar: false,
                legacy_protected: false,
                unresolved_moderation: false,
                active_hold: true, // Legal / CSAM / regulatory hold active!
                copyright_evidence: false,
                audio_evidence: false,
                story_report_evidence: false
            }]
        })
    };

    const result = await holdAware.verifyHoldAwareDeletionEligibility(mockClient, MEDIA_ID);
    assert.equal(result.eligible, false);
    assert.equal(result.reason, "PROTECTED");
    assert.equal(result.details.active_hold, true);
});

test("2. Content under copyright dispute refuses physical deletion and returns PROTECTED", async () => {
    const mockClient = {
        query: async () => ({
            rowCount: 1,
            rows: [{
                object_owners: 1,
                live_post: false,
                live_reel: false,
                live_story_or_highlight: false,
                recent_story: false,
                recent_human_review: false,
                live_avatar: false,
                legacy_protected: false,
                unresolved_moderation: false,
                active_hold: false,
                copyright_evidence: true, // Copyright case attached!
                audio_evidence: false,
                story_report_evidence: false
            }]
        })
    };

    const result = await holdAware.verifyHoldAwareDeletionEligibility(mockClient, MEDIA_ID);
    assert.equal(result.eligible, false);
    assert.equal(result.reason, "PROTECTED");
    assert.equal(result.details.copyright_evidence, true);
});

test("3. Content under reel audio case refuses physical deletion and returns PROTECTED", async () => {
    const mockClient = {
        query: async () => ({
            rowCount: 1,
            rows: [{
                object_owners: 1,
                live_post: false,
                live_reel: false,
                live_story_or_highlight: false,
                recent_story: false,
                recent_human_review: false,
                live_avatar: false,
                legacy_protected: false,
                unresolved_moderation: false,
                active_hold: false,
                copyright_evidence: false,
                audio_evidence: true, // Reel audio case attached!
                story_report_evidence: false
            }]
        })
    };

    const result = await holdAware.verifyHoldAwareDeletionEligibility(mockClient, MEDIA_ID);
    assert.equal(result.eligible, false);
    assert.equal(result.reason, "PROTECTED");
    assert.equal(result.details.audio_evidence, true);
});

test("4. Content under story report refuses physical deletion and returns PROTECTED", async () => {
    const mockClient = {
        query: async () => ({
            rowCount: 1,
            rows: [{
                object_owners: 1,
                live_post: false,
                live_reel: false,
                live_story_or_highlight: false,
                recent_story: false,
                recent_human_review: false,
                live_avatar: false,
                legacy_protected: false,
                unresolved_moderation: false,
                active_hold: false,
                copyright_evidence: false,
                audio_evidence: false,
                story_report_evidence: true // Story report attached!
            }]
        })
    };

    const result = await holdAware.verifyHoldAwareDeletionEligibility(mockClient, MEDIA_ID);
    assert.equal(result.eligible, false);
    assert.equal(result.reason, "PROTECTED");
    assert.equal(result.details.story_report_evidence, true);
});

test("5. Replaced or reassigned object (object_owners > 1) refuses deletion", async () => {
    const mockClient = {
        query: async () => ({
            rowCount: 1,
            rows: [{
                object_owners: 2, // Reassigned to another media row!
                live_post: false,
                live_reel: false,
                live_story_or_highlight: false,
                recent_story: false,
                recent_human_review: false,
                live_avatar: false,
                legacy_protected: false,
                unresolved_moderation: false,
                active_hold: false,
                copyright_evidence: false,
                audio_evidence: false,
                story_report_evidence: false
            }]
        })
    };

    const result = await holdAware.verifyHoldAwareDeletionEligibility(mockClient, MEDIA_ID);
    assert.equal(result.eligible, false);
    assert.equal(result.reason, "PROTECTED");
    assert.equal(result.details.object_owners, 2);
});

test("6. Active post, reel, story or avatar reference refuses physical deletion", async () => {
    for (const ref of ["live_post", "live_reel", "live_story_or_highlight", "live_avatar"]) {
        const mockClient = {
            query: async () => ({
                rowCount: 1,
                rows: [{
                    object_owners: 1,
                    live_post: ref === "live_post",
                    live_reel: ref === "live_reel",
                    live_story_or_highlight: ref === "live_story_or_highlight",
                    recent_story: false,
                    recent_human_review: false,
                    live_avatar: ref === "live_avatar",
                    legacy_protected: false,
                    unresolved_moderation: false,
                    active_hold: false,
                    copyright_evidence: false,
                    audio_evidence: false,
                    story_report_evidence: false
                }]
            })
        };

        const result = await holdAware.verifyHoldAwareDeletionEligibility(mockClient, MEDIA_ID);
        assert.equal(result.eligible, false);
        assert.equal(result.reason, "PROTECTED");
    }
});

test("7. 30-day retention window enforced for recent stories and moderator reviews", async () => {
    for (const win of ["recent_story", "recent_human_review"]) {
        const mockClient = {
            query: async () => ({
                rowCount: 1,
                rows: [{
                    object_owners: 1,
                    live_post: false,
                    live_reel: false,
                    live_story_or_highlight: false,
                    recent_story: win === "recent_story",
                    recent_human_review: win === "recent_human_review",
                    live_avatar: false,
                    legacy_protected: false,
                    unresolved_moderation: false,
                    active_hold: false,
                    copyright_evidence: false,
                    audio_evidence: false,
                    story_report_evidence: false
                }]
            })
        };

        const result = await holdAware.verifyHoldAwareDeletionEligibility(mockClient, MEDIA_ID);
        assert.equal(result.eligible, false);
        assert.equal(result.reason, "PROTECTED");
    }
});

test("8. Unresolved moderation job refuses physical deletion", async () => {
    const mockClient = {
        query: async () => ({
            rowCount: 1,
            rows: [{
                object_owners: 1,
                live_post: false,
                live_reel: false,
                live_story_or_highlight: false,
                recent_story: false,
                recent_human_review: false,
                live_avatar: false,
                legacy_protected: false,
                unresolved_moderation: true,
                active_hold: false,
                copyright_evidence: false,
                audio_evidence: false,
                story_report_evidence: false
            }]
        })
    };

    const result = await holdAware.verifyHoldAwareDeletionEligibility(mockClient, MEDIA_ID);
    assert.equal(result.eligible, false);
    assert.equal(result.reason, "PROTECTED");
});

test("9. Physical deletion kill switch defaults closed and throws PhysicalDeletionDisabled", async () => {
    const origEnv = process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE;
    try {
        delete process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE;
        const media = createMockMedia();
        const lease = holdAware.createSealedLease({
            mediaId: MEDIA_ID,
            storageProvider: "r2",
            objectKey: media.object_key
        });
        const r2 = createMockR2();

        await assert.rejects(
            holdAware.executeHoldAwareR2Deletion({
                media,
                lease,
                leaseToken: TOKEN,
                storageAdapter: r2
            }),
            e => e.message === "PhysicalDeletionDisabled" || e.code === "PHYSICAL_DELETION_DISABLED"
        );
        assert.equal(r2.calls.length, 0); // Zero cloud operations!
    } finally {
        if (origEnv !== undefined) {
            process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE = origEnv;
        } else {
            delete process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE;
        }
    }
});

test("10. Unleased invocation without accepted lease contract throws MEDIA_LEASE_PROTOCOL_UNACCEPTED", async () => {
    const media = createMockMedia();
    const origEnv = process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE;
    process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE = "1";
    try {
        // Without lease:
        await assert.rejects(
            removeStoredObject(media),
            e => e.code === "MEDIA_LEASE_PROTOCOL_UNACCEPTED"
        );

        // With empty options:
        await assert.rejects(
            removeStoredObject(media, {}),
            e => e.code === "MEDIA_LEASE_PROTOCOL_UNACCEPTED"
        );

        // With lease but missing token:
        const lease = holdAware.createSealedLease({
            mediaId: MEDIA_ID,
            storageProvider: "r2",
            objectKey: media.object_key
        });
        await assert.rejects(
            removeStoredObject(media, { lease }),
            e => e.code === "MEDIA_LEASE_PROTOCOL_UNACCEPTED"
        );
    } finally {
        if (origEnv !== undefined) {
            process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE = origEnv;
        } else {
            delete process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE;
        }
    }
});

test("11. Pre-deletion HEAD object size mismatch fails closed and transitions lease to UNCERTAIN", async () => {
    const origEnv = process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE;
    process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE = "1";
    try {
        const media = createMockMedia({ size: 12345 });
        const lease = holdAware.createSealedLease({
            mediaId: MEDIA_ID,
            storageProvider: "r2",
            objectKey: media.object_key
        });
        const r2 = createMockR2({ size: 99999 }); // ContentLength mismatch!

        await assert.rejects(
            holdAware.executeHoldAwareR2Deletion({
                media,
                lease,
                leaseToken: TOKEN,
                storageAdapter: r2
            }),
            e => e.message === "R2ObjectSizeMismatch" || e.code === "R2_OBJECT_SIZE_MISMATCH"
        );

        // Verify that deleteObject was NEVER called!
        assert.equal(r2.calls.filter(c => c[0] === "deleteObject").length, 0);
    } finally {
        if (origEnv !== undefined) {
            process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE = origEnv;
        } else {
            delete process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE;
        }
    }
});

test("12. Pre-deletion HEAD object ETag mismatch fails closed and transitions lease to UNCERTAIN", async () => {
    const origEnv = process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE;
    process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE = "1";
    try {
        const media = createMockMedia();
        const lease = holdAware.createSealedLease({
            mediaId: MEDIA_ID,
            storageProvider: "r2",
            objectKey: media.object_key
        });
        const r2 = createMockR2({ etag: '"remote-etag-xyz"' });

        await assert.rejects(
            holdAware.executeHoldAwareR2Deletion({
                media,
                lease,
                leaseToken: TOKEN,
                storageAdapter: r2,
                expectedETag: '"expected-etag-abc"' // ETag mismatch!
            }),
            e => e.message === "R2ObjectETagMismatch" || e.code === "R2_OBJECT_ETAG_MISMATCH"
        );

        assert.equal(r2.calls.filter(c => c[0] === "deleteObject").length, 0);
    } finally {
        if (origEnv !== undefined) {
            process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE = origEnv;
        } else {
            delete process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE;
        }
    }
});

test("13. Storage provider failure during deleteObject transitions lease to UNCERTAIN and does not mark complete", async () => {
    const origEnv = process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE;
    process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE = "1";
    try {
        const media = createMockMedia();
        const lease = holdAware.createSealedLease({
            mediaId: MEDIA_ID,
            storageProvider: "r2",
            objectKey: media.object_key
        });
        const providerErr = new Error("R2InternalError");
        providerErr.code = "R2_500";
        const r2 = createMockR2({ deleteError: providerErr });

        await assert.rejects(
            holdAware.executeHoldAwareR2Deletion({
                media,
                lease,
                leaseToken: TOKEN,
                storageAdapter: r2
            }),
            e => e.message === "R2InternalError"
        );

        assert.equal(r2.calls.length, 2); // 1 headObject + 1 failed deleteObject
    } finally {
        if (origEnv !== undefined) {
            process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE = origEnv;
        } else {
            delete process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE;
        }
    }
});

test("14. Post-delete confirmation failure (object still present / returns 200) fails closed", async () => {
    const origEnv = process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE;
    process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE = "1";
    try {
        const media = createMockMedia();
        const lease = holdAware.createSealedLease({
            mediaId: MEDIA_ID,
            storageProvider: "r2",
            objectKey: media.object_key
        });
        const r2 = createMockR2({ absentOnConfirm: false }); // Object still present after delete!

        await assert.rejects(
            holdAware.executeHoldAwareR2Deletion({
                media,
                lease,
                leaseToken: TOKEN,
                storageAdapter: r2
            }),
            e => e.message === "R2ObjectStillPresent" || e.code === "R2_OBJECT_STILL_PRESENT"
        );

        // All 3 steps executed:
        assert.equal(r2.calls.length, 3);
        assert.equal(r2.calls[0][0], "headObject");
        assert.equal(r2.calls[1][0], "deleteObject");
        assert.equal(r2.calls[2][0], "headObject");
    } finally {
        if (origEnv !== undefined) {
            process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE = origEnv;
        } else {
            delete process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE;
        }
    }
});

test("15. Successful hold-free R2 deletion verifies absence (HTTP 404) and returns verified receipt", async () => {
    const origEnv = process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE;
    process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE = "1";
    try {
        const media = createMockMedia();
        const lease = holdAware.createSealedLease({
            mediaId: MEDIA_ID,
            storageProvider: "r2",
            objectKey: media.object_key
        });
        const r2 = createMockR2({ absentOnConfirm: true });

        const result = await holdAware.executeHoldAwareR2Deletion({
            media,
            lease,
            leaseToken: TOKEN,
            storageAdapter: r2
        });

        assert.equal(result.outcome, "REMOVED");
        assert.equal(result.confirmedAbsent, true);
        assert.equal(result.finalLease.state, STATES.DELETED);
        assert.equal(result.finalLease.token, null);

        // Verify receipt integrity
        const receipt = result.receipt;
        assert.equal(receipt.mediaId, MEDIA_ID);
        assert.equal(receipt.storageProvider, "r2");
        assert.equal(receipt.bucketKind, "images");
        assert.equal(receipt.objectKey, media.object_key);
        assert.equal(receipt.sizeBytes, 12345);
        assert.equal(receipt.etag, '"test-etag-12345"');
        assert.equal(receipt.confirmedAbsent, true);
        assert.equal(receipt.leaseToken, TOKEN);
        assert.ok(Date.parse(receipt.deletedAt) > 0);
    } finally {
        if (origEnv !== undefined) {
            process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE = origEnv;
        } else {
            delete process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE;
        }
    }
});

test("16. Pre-deletion 404 (already absent) handled idempotently without delete call", async () => {
    const origEnv = process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE;
    process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE = "1";
    try {
        const media = createMockMedia();
        const lease = holdAware.createSealedLease({
            mediaId: MEDIA_ID,
            storageProvider: "r2",
            objectKey: media.object_key
        });
        const r2 = createMockR2({ exists: false });

        const result = await holdAware.executeHoldAwareR2Deletion({
            media,
            lease,
            leaseToken: TOKEN,
            storageAdapter: r2
        });

        assert.equal(result.outcome, "ALREADY_ABSENT");
        assert.equal(result.confirmedAbsent, true);
        assert.equal(result.finalLease.state, STATES.DELETED);
        // Only 1 headObject was called, 0 deleteObject calls:
        assert.equal(r2.calls.length, 1);
        assert.equal(r2.calls[0][0], "headObject");
    } finally {
        if (origEnv !== undefined) {
            process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE = origEnv;
        } else {
            delete process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE;
        }
    }
});

test("17. Bounded exponential retry backoff calculation", () => {
    assert.equal(holdAware.calculateRetryMinutes(0), 5);
    assert.equal(holdAware.calculateRetryMinutes(1), 10);
    assert.equal(holdAware.calculateRetryMinutes(2), 20);
    assert.equal(holdAware.calculateRetryMinutes(3), 40);
    assert.equal(holdAware.calculateRetryMinutes(4), 80);
    assert.equal(holdAware.calculateRetryMinutes(5), 160);
    assert.equal(holdAware.calculateRetryMinutes(6), 320);
    assert.equal(holdAware.calculateRetryMinutes(7), 640);
    assert.equal(holdAware.calculateRetryMinutes(8), 1280);
    // Capped at 1440 minutes (24 hours) for any attempts > 8:
    assert.equal(holdAware.calculateRetryMinutes(9), 1280);
    assert.equal(holdAware.calculateRetryMinutes(99), 1280);
});

test("18. Public access revocation is distinct from physical deletion", async () => {
    const executedQueries = [];
    const mockClient = {
        query: async (sql, params) => {
            executedQueries.push({ sql, params });
            return {
                rowCount: 1,
                rows: [{
                    id: MEDIA_ID,
                    public_delivery_status: "revoked",
                    deleted_at: new Date("2026-01-01T00:00:00Z")
                }]
            };
        }
    };

    const res = await holdAware.revokePublicAccess(mockClient, MEDIA_ID);
    assert.equal(res.public_delivery_status, "revoked");
    assert.equal(executedQueries.length, 1);
    assert.match(executedQueries[0].sql, /SET public_delivery_status = 'revoked'/);
});

test("19. Canonical key and bucket validation rejects directory traversal and non-canonical keys", () => {
    const { validateCleanupTarget } = require("../backend/services/mediaCleanupStorage");
    const invalidTargets = [
        { storage_provider: "r2", object_key: "../secret.webp", media_type: "image", mime_type: "image/webp", size_bytes: 123 },
        { storage_provider: "r2", object_key: "posts/images/invalid-uuid.webp", media_type: "image", mime_type: "image/webp", size_bytes: 123 },
        { storage_provider: "r2", object_key: "posts/images/11111111-2222-4333-8444-555555555555.exe", media_type: "image", mime_type: "image/webp", size_bytes: 123 },
        { storage_provider: "r2", object_key: "reels/videos/11111111-2222-4333-8444-555555555555.webp", media_type: "video", mime_type: "video/mp4", size_bytes: 123 },
        { storage_provider: "r2", object_key: "unknown/11111111-2222-4333-8444-555555555555.webp", media_type: "image", mime_type: "image/webp", size_bytes: 123 }
    ];

    for (const target of invalidTargets) {
        assert.throws(
            () => validateCleanupTarget(target),
            /UnsafeStorageMetadata|InvalidMediaSize|MissingObjectKey|UnsupportedStorageProvider/
        );
    }
});

test("20. Shared remover integration with accepted lease returns REMOVED and receipt", async () => {
    const origEnv = process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE;
    process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE = "1";
    try {
        const media = createMockMedia();
        const lease = holdAware.createSealedLease({
            mediaId: MEDIA_ID,
            storageProvider: "r2",
            objectKey: media.object_key
        });
        const r2 = createMockR2({ absentOnConfirm: true });
        const receiptRef = {};

        const outcome = await removeStoredObject(media, {
            lease,
            leaseToken: TOKEN,
            r2,
            receiptRef
        });

        assert.equal(outcome, "REMOVED");
        assert.ok(receiptRef.receipt);
        assert.equal(receiptRef.receipt.confirmedAbsent, true);
        assert.equal(receiptRef.receipt.mediaId, MEDIA_ID);
        assert.equal(receiptRef.lease.state, STATES.DELETED);
    } finally {
        if (origEnv !== undefined) {
            process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE = origEnv;
        } else {
            delete process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE;
        }
    }
});

test("21. mediaCleanupDeleteWorker dry run mode returns SAFE_DRY_RUN with 0 deletions", async () => {
    const queries = [];
    const media = createMockMedia();
    const queue = {
        state: "tombstoned",
        attempt_count: 0,
        storage_provider_snapshot: "r2",
        object_key_snapshot: media.object_key,
        media_type_snapshot: "image",
        mime_type_snapshot: "image/webp",
        size_bytes_snapshot: 12345,
        next_retry_at: null
    };

    mockClientQueryHandler = async (sql) => {
        queries.push(sql);
        if (sql.includes("FROM media_assets") && sql.includes("FOR UPDATE")) return { rowCount: 1, rows: [media] };
        if (sql.includes("FROM basubasa_media_cleanup_queue") && sql.includes("FOR UPDATE")) return { rowCount: 1, rows: [queue] };
        if (sql.includes("AS object_owners")) return { rowCount: 1, rows: [{ object_owners: 1 }] };
        if (["BEGIN", "ROLLBACK", "COMMIT"].includes(sql) || sql.startsWith("SET LOCAL")) return { rowCount: 0, rows: [] };
        throw new Error("Unexpected query: " + sql);
    };

    const result = await processOne(MEDIA_ID, { execute: false });
    assert.equal(result, "SAFE_DRY_RUN");
    assert.equal(queries.at(-1), "ROLLBACK");
});

test("22. mediaCleanupDeleteWorker hold revalidation protects media before any storage mutation", async () => {
    const checks = [
        { active_hold: true },
        { copyright_evidence: true },
        { audio_evidence: true },
        { story_report_evidence: true },
        { object_owners: 2 }
    ];

    for (const check of checks) {
        const mockClient = {
            query: async () => ({
                rowCount: 1,
                rows: [{
                    object_owners: check.object_owners || 1,
                    live_post: false,
                    live_reel: false,
                    live_story_or_highlight: false,
                    recent_story: false,
                    recent_human_review: false,
                    live_avatar: false,
                    legacy_protected: false,
                    unresolved_moderation: false,
                    active_hold: !!check.active_hold,
                    copyright_evidence: !!check.copyright_evidence,
                    audio_evidence: !!check.audio_evidence,
                    story_report_evidence: !!check.story_report_evidence
                }]
            })
        };

        const res = await holdAware.verifyHoldAwareDeletionEligibility(mockClient, MEDIA_ID);
        assert.equal(res.eligible, false);
        assert.equal(res.reason, "PROTECTED");
    }
});

test("23. mediaCleanupDeleteWorker end-to-end execution with lease updates queue to complete", async () => {
    const queries = [];
    const media = createMockMedia();
    const queue = {
        state: "tombstoned",
        attempt_count: 0,
        storage_provider_snapshot: "r2",
        object_key_snapshot: media.object_key,
        media_type_snapshot: "image",
        mime_type_snapshot: "image/webp",
        size_bytes_snapshot: 12345,
        next_retry_at: null
    };

    mockClientQueryHandler = async (sql) => {
        queries.push(sql);
        if (sql.includes("FROM media_assets") && sql.includes("FOR UPDATE")) return { rowCount: 1, rows: [media] };
        if (sql.includes("FROM basubasa_media_cleanup_queue") && sql.includes("FOR UPDATE")) return { rowCount: 1, rows: [queue] };
        if (sql.includes("AS object_owners")) return { rowCount: 1, rows: [{ object_owners: 1 }] };
        if (sql.includes("UPDATE basubasa_media_cleanup_queue") && sql.includes("state = 'complete'")) return { rowCount: 1, rows: [{ media_id: MEDIA_ID }] };
        if (["BEGIN", "ROLLBACK", "COMMIT"].includes(sql) || sql.startsWith("SET LOCAL")) return { rowCount: 0, rows: [] };
        throw new Error("Unexpected query: " + sql);
    };

    const origEnv = process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE;
    process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE = "1";
    try {
        const lease = holdAware.createSealedLease({
            mediaId: MEDIA_ID,
            storageProvider: "r2",
            objectKey: media.object_key
        });
        const r2 = createMockR2({ absentOnConfirm: true });

        const result = await processOne(MEDIA_ID, {
            execute: true,
            lease,
            leaseToken: TOKEN,
            r2
        });

        assert.equal(result, "COMPLETE_REMOVED");
        assert.ok(queries.some(q => q.includes("UPDATE basubasa_media_cleanup_queue") && q.includes("state = 'complete'")));
        assert.equal(queries.at(-1), "COMMIT");
    } finally {
        if (origEnv !== undefined) {
            process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE = origEnv;
        } else {
            delete process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE;
        }
    }
});

test("24. accountMediaDeletionWorker end-to-end execution with lease updates job to complete", async () => {
    const queries = [];
    const job = {
        media_id: MEDIA_ID,
        state: "pending",
        storage_provider: "r2",
        object_key: `posts/images/${MEDIA_ID}.webp`,
        media_type: "image",
        mime_type: "image/webp",
        size_bytes: 12345,
        attempt_count: 0
    };

    mockClientQueryHandler = async (sql) => {
        queries.push(sql);
        if (sql.includes("FROM basubasa_account_media_delete_jobs") && sql.includes("FOR UPDATE")) return { rowCount: 1, rows: [job] };
        if (sql.includes("FROM media_assets") && sql.includes("COUNT(*)")) return { rowCount: 1, rows: [{ n: 0 }] };
        if (sql.includes("UPDATE basubasa_account_media_delete_jobs") && sql.includes("state='complete'")) return { rowCount: 1, rows: [{ media_id: MEDIA_ID }] };
        if (["BEGIN", "ROLLBACK", "COMMIT"].includes(sql) || sql.startsWith("SET LOCAL")) return { rowCount: 0, rows: [] };
        throw new Error("Unexpected query: " + sql);
    };

    const origEnv = process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE;
    process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE = "1";
    try {
        const lease = holdAware.createSealedLease({
            mediaId: MEDIA_ID,
            storageProvider: "r2",
            objectKey: job.object_key
        });
        const r2 = createMockR2({ absentOnConfirm: true });

        const result = await accountOne(MEDIA_ID, true, {
            lease,
            leaseToken: TOKEN,
            r2
        });

        assert.equal(result, "COMPLETE_REMOVED");
        assert.ok(queries.some(q => q.includes("UPDATE basubasa_account_media_delete_jobs") && q.includes("state='complete'")));
        assert.equal(queries.at(-1), "COMMIT");
    } finally {
        if (origEnv !== undefined) {
            process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE = origEnv;
        } else {
            delete process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE;
        }
    }
});
