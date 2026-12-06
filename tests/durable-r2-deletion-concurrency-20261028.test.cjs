"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

// Mock DB pool cache to prevent live database connections or DB_HOST requirements
const mockDbModule = {
    query: async () => ({ rowCount: 0, rows: [] }),
    connect: async () => ({
        query: async () => ({ rowCount: 0, rows: [] }),
        release: () => {}
    })
};
require.cache[require.resolve("../backend/db")] = {
    id: require.resolve("../backend/db"),
    filename: require.resolve("../backend/db"),
    loaded: true,
    exports: mockDbModule
};

const leaseProtocol = require("../backend/services/mediaDeletionLeaseProtocol");
const { STATES, change } = leaseProtocol;

const holdAware = require("../backend/services/holdAwareR2Deletion");
const {
    createSealedLease,
    executeHoldAwareR2Deletion,
    createDurableSeal,
    coordinateEvidenceAdmission,
    acquireDeletionLease,
    recordUncertainOutcome,
    recordDeletionSuccess,
    verifyKeyReservation
} = holdAware;

const { removeStoredObject } = require("../backend/services/mediaCleanupObjectRemover");

function createMockDb({
    mediaRow = null,
    sealRow = null,
    queueRow = null,
    holds = [],
    copyrightCases = [],
    audioCases = [],
    storyReports = [],
    reservations = []
} = {}) {
    const state = {
        media: mediaRow ? { ...mediaRow } : null,
        seal: sealRow ? { ...sealRow } : null,
        queue: queueRow ? { ...queueRow } : null,
        holds: [...holds],
        copyrightCases: [...copyrightCases],
        audioCases: [...audioCases],
        storyReports: [...storyReports],
        reservations: [...reservations],
        queries: []
    };

    const client = {
        state,
        query: async (sql, params = []) => {
            state.queries.push({ sql, params });

            // SELECT FROM media_assets
            if (/FROM\s+public\.media_assets|FROM\s+media_assets/i.test(sql)) {
                if (/FOR (?:KEY )?SHARE|FOR UPDATE/i.test(sql)) {
                    if (state.media && state.media.id === params[0]) {
                        return { rowCount: 1, rows: [{ ...state.media }] };
                    }
                    return { rowCount: 0, rows: [] };
                }
                if (/COUNT\(\*\)::int\s+FROM\s+media_assets/i.test(sql)) {
                    // Key ownership check
                    const matches = state.media && state.media.object_key === params[1] ? 1 : 0;
                    return { rowCount: 1, rows: [{ object_owners: matches, n: matches, id: state.media?.id }] };
                }
                if (state.media && state.media.id === params[0]) {
                    // Full eligibility check query
                    return {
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
                            active_hold: state.holds.some(h => h.media_id === params[0]),
                            copyright_evidence: state.copyrightCases.some(c => c.media_id === params[0]),
                            audio_evidence: state.audioCases.some(a => a.source_video_media_id === params[0]),
                            story_report_evidence: state.storyReports.some(s => s.media_id === params[0])
                        }]
                    };
                }
                return { rowCount: 0, rows: [] };
            }

            // SELECT / UPDATE / INSERT basubasa_media_deletion_seals_v1
            if (/basubasa_media_deletion_seals_v1/i.test(sql)) {
                if (/SELECT[\s\S]*FROM\s+public\.basubasa_media_deletion_seals_v1/i.test(sql)) {
                    if (state.seal && state.seal.media_id === params[0]) {
                        return { rowCount: 1, rows: [{ ...state.seal }] };
                    }
                    return { rowCount: 0, rows: [] };
                }
                if (/INSERT[\s\S]*INTO\s+public\.basubasa_media_deletion_seals_v1/i.test(sql)) {
                    state.seal = {
                        media_id: params[0],
                        storage_provider: params[1],
                        object_key: params[2],
                        state: "sealed",
                        token: null,
                        sealed_at: params[3],
                        transition_at: params[3]
                    };
                    return { rowCount: 1, rows: [{ ...state.seal }] };
                }
                if (/UPDATE\s+public\.basubasa_media_deletion_seals_v1/i.test(sql)) {
                    if (state.seal && state.seal.media_id === params[0]) {
                        if (/SET\s+state\s*=\s*'quarantined'/i.test(sql)) {
                            state.seal.state = "quarantined";
                            state.seal.token = null;
                            state.seal.transition_at = params[1];
                        } else if (/SET\s+state\s*=\s*'deleting'/i.test(sql)) {
                            state.seal.state = "deleting";
                            state.seal.token = params[1];
                            state.seal.transition_at = params[2];
                        } else if (/SET\s+state\s*=\s*'uncertain'/i.test(sql)) {
                            state.seal.state = "uncertain";
                            state.seal.token = null;
                            state.seal.transition_at = params[1];
                        } else if (/SET\s+state\s*=\s*'deleted'/i.test(sql)) {
                            state.seal.state = "deleted";
                            state.seal.token = null;
                            state.seal.deleted_at = params[1];
                            state.seal.transition_at = params[1];
                        }
                        return { rowCount: 1, rows: [{ ...state.seal }] };
                    }
                    return { rowCount: 0, rows: [] };
                }
            }

            // UPDATE basubasa_media_cleanup_queue
            if (/basubasa_media_cleanup_queue/i.test(sql)) {
                if (state.queue && state.queue.media_id === params[0]) {
                    if (/state\s*=\s*'uncertain'/i.test(sql)) {
                        state.queue.state = "uncertain";
                        state.queue.last_error = params[1];
                        state.queue.next_retry_at = null;
                    } else if (/state\s*=\s*'complete'/i.test(sql)) {
                        state.queue.state = "complete";
                        state.queue.last_error = null;
                    } else if (/state\s*=\s*'retry'/i.test(sql)) {
                        state.queue.state = "retry";
                        state.queue.last_error = params[2];
                    }
                    return { rowCount: 1, rows: [{ ...state.queue }] };
                }
                return { rowCount: 0, rows: [] };
            }

            // UPDATE basubasa_account_media_delete_jobs
            if (/UPDATE\s+basubasa_account_media_delete_jobs/i.test(sql)) {
                return { rowCount: 1, rows: [{ media_id: params[0] }] };
            }

            // SELECT basubasa_media_object_key_reservations_v1
            if (/basubasa_media_object_key_reservations_v1/i.test(sql)) {
                const match = state.reservations.find(r => r.storage_provider === params[0] && r.object_key === params[1]);
                if (match) {
                    return { rowCount: 1, rows: [{ original_media_id: match.original_media_id }] };
                }
                return { rowCount: 0, rows: [] };
            }

            return { rowCount: 0, rows: [] };
        }
    };

    return client;
}

function createMockR2(store = new Map()) {
    return {
        store,
        calls: [],
        headObject: async ({ kind, key }) => {
            const k = `${kind}:${key}`;
            const obj = store.get(k);
            if (!obj) {
                const err = new Error("NotFound");
                err.name = "NotFound";
                err.$metadata = { httpStatusCode: 404 };
                throw err;
            }
            return {
                ContentLength: obj.data.length,
                ETag: obj.etag,
                ContentType: obj.contentType
            };
        },
        deleteObject: async ({ kind, key }) => {
            const k = `${kind}:${key}`;
            store.delete(k);
            return {};
        }
    };
}

test("1. Hold arriving BEFORE deletion claim (SEALED state) quarantines seal and prevents deletion", async () => {
    const mediaId = crypto.randomUUID();
    const objectKey = `posts/images/${mediaId}.webp`;

    const client = createMockDb({
        mediaRow: { id: mediaId, storage_provider: "r2", object_key: objectKey, deleted_at: null },
        sealRow: { media_id: mediaId, storage_provider: "r2", object_key: objectKey, state: "sealed", token: null }
    });

    // An incoming copyright case coordinates evidence admission
    const coord = await coordinateEvidenceAdmission(client, mediaId, { evidenceType: "copyright" });
    assert.equal(coord.admitted, true);
    assert.equal(coord.preserved, false); // DB quarantine is not verified object preservation.
    assert.equal(coord.physicalPreservationVerified, false);
    assert.equal(coord.quarantined, true);
    assert.equal(client.state.seal.state, "quarantined");

    // Worker attempts to acquire deletion lease on the quarantined media
    await assert.rejects(
        async () => {
            await acquireDeletionLease(client, mediaId);
        },
        (err) => {
            assert.equal(err.code, "MEDIA_HOLD_PRESERVED");
            return true;
        }
    );
});

test("2. Hold arriving DURING deletion I/O (DELETING state) admits report but records unconfirmed preservation", async () => {
    const mediaId = crypto.randomUUID();
    const objectKey = `posts/images/${mediaId}.webp`;
    const activeToken = crypto.randomUUID();

    const client = createMockDb({
        mediaRow: { id: mediaId, storage_provider: "r2", object_key: objectKey, deleted_at: null },
        sealRow: { media_id: mediaId, storage_provider: "r2", object_key: objectKey, state: "deleting", token: activeToken }
    });

    // Evidence admission arriving while DELETING:
    // Report is accepted and committed, but preservation is explicitly NOT GUARANTEED.
    const result = await coordinateEvidenceAdmission(client, mediaId, { evidenceType: "story_report" });
    assert.equal(result.admitted, true);
    assert.equal(result.preserved, false); // Never falsely claim object was preserved
    assert.equal(result.sealState, "deleting");
    assert.equal(result.preservationStatus, "ADMITTED_PRESERVATION_UNCONFIRMED");
});

test("3. Pre-deletion size mismatch fails closed, burns token, and transitions lease to UNCERTAIN", async () => {
    process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE = "1";
    try {
        const mediaId = crypto.randomUUID();
        const objectKey = `posts/images/${mediaId}.webp`;
        const leaseToken = crypto.randomUUID();

        const mockR2 = createMockR2();
        // Stored object has 2048 bytes
        mockR2.store.set(`images:${objectKey}`, { data: Buffer.alloc(2048), etag: '"etag-2048"' });

        const lease = createSealedLease({ mediaId, storageProvider: "r2", objectKey });

        // Expected size is 1024 bytes (mismatch!)
        const media = {
            id: mediaId,
            storage_provider: "r2",
            object_key: objectKey,
            media_type: "image",
            mime_type: "image/webp",
            size_bytes: 1024
        };

        await assert.rejects(
            async () => {
                await executeHoldAwareR2Deletion({
                    media,
                    lease,
                    leaseToken,
                    storageAdapter: mockR2
                });
            },
            (err) => {
                assert.equal(err.code, "R2_OBJECT_SIZE_MISMATCH");
                assert.equal(err.lease.state, "uncertain");
                assert.equal(err.lease.token, null);
                return true;
            }
        );

        // Verify object was NOT deleted from storage
        assert.ok(mockR2.store.has(`images:${objectKey}`));
    } finally {
        delete process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE;
    }
});

test("4. Pre-deletion ETag mismatch fails closed, burns token, and transitions lease to UNCERTAIN", async () => {
    process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE = "1";
    try {
        const mediaId = crypto.randomUUID();
        const objectKey = `posts/images/${mediaId}.webp`;
        const leaseToken = crypto.randomUUID();

        const mockR2 = createMockR2();
        mockR2.store.set(`images:${objectKey}`, { data: Buffer.alloc(1024), etag: '"remote-different-etag"' });

        const lease = createSealedLease({ mediaId, storageProvider: "r2", objectKey });
        const media = {
            id: mediaId,
            storage_provider: "r2",
            object_key: objectKey,
            media_type: "image",
            mime_type: "image/webp",
            size_bytes: 1024
        };

        await assert.rejects(
            async () => {
                await executeHoldAwareR2Deletion({
                    media,
                    lease,
                    leaseToken,
                    storageAdapter: mockR2,
                    expectedETag: '"expected-original-etag"'
                });
            },
            (err) => {
                assert.equal(err.code, "R2_OBJECT_ETAG_MISMATCH");
                assert.equal(err.lease.state, "uncertain");
                assert.equal(err.lease.token, null);
                return true;
            }
        );

        assert.ok(mockR2.store.has(`images:${objectKey}`));
    } finally {
        delete process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE;
    }
});

test("5. Remote DeleteObject failure marks lease UNCERTAIN and records halt without auto-retry", async () => {
    process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE = "1";
    try {
        const mediaId = crypto.randomUUID();
        const objectKey = `posts/images/${mediaId}.webp`;
        const leaseToken = crypto.randomUUID();

        const mockR2 = createMockR2();
        mockR2.store.set(`images:${objectKey}`, { data: Buffer.alloc(1024), etag: '"etag-1024"' });
        mockR2.deleteObject = async () => {
            const err = new Error("GatewayTimeout");
            err.code = "504_GATEWAY_TIMEOUT";
            throw err;
        };

        const client = createMockDb({
            mediaRow: { id: mediaId, storage_provider: "r2", object_key: objectKey },
            sealRow: { media_id: mediaId, storage_provider: "r2", object_key: objectKey, state: "deleting", token: leaseToken },
            queueRow: { media_id: mediaId, state: "tombstoned" }
        });

        const lease = createSealedLease({ mediaId, storageProvider: "r2", objectKey });
        const media = {
            id: mediaId,
            storage_provider: "r2",
            object_key: objectKey,
            media_type: "image",
            mime_type: "image/webp",
            size_bytes: 1024
        };

        let failureErr;
        try {
            await executeHoldAwareR2Deletion({
                media,
                lease,
                leaseToken,
                storageAdapter: mockR2
            });
        } catch (err) {
            failureErr = err;
        }

        assert.ok(failureErr);
        assert.equal(failureErr.lease.state, "uncertain");

        // Record uncertain outcome in database
        const res = await recordUncertainOutcome(client, mediaId, {
            leaseToken,
            error: failureErr
        });
        assert.equal(res.state, "uncertain");
        assert.equal(client.state.seal.state, "uncertain");
        assert.equal(client.state.queue.state, "uncertain");
        assert.equal(client.state.queue.next_retry_at, null); // AUTO-RETRY HALTED
    } finally {
        delete process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE;
    }
});

test("6. Post-delete confirmation failure (object still present) fails closed and marks lease UNCERTAIN", async () => {
    process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE = "1";
    try {
        const mediaId = crypto.randomUUID();
        const objectKey = `posts/images/${mediaId}.webp`;
        const leaseToken = crypto.randomUUID();

        const mockR2 = createMockR2();
        // Stored object persists even after deleteObject (mocking provider consistency delay or failure)
        mockR2.store.set(`images:${objectKey}`, { data: Buffer.alloc(1024), etag: '"etag-1024"' });
        mockR2.deleteObject = async () => {}; // No-op, file remains!

        const lease = createSealedLease({ mediaId, storageProvider: "r2", objectKey });
        const media = {
            id: mediaId,
            storage_provider: "r2",
            object_key: objectKey,
            media_type: "image",
            mime_type: "image/webp",
            size_bytes: 1024
        };

        await assert.rejects(
            async () => {
                await executeHoldAwareR2Deletion({
                    media,
                    lease,
                    leaseToken,
                    storageAdapter: mockR2
                });
            },
            (err) => {
                assert.equal(err.code, "R2_OBJECT_STILL_PRESENT");
                assert.equal(err.lease.state, "uncertain");
                return true;
            }
        );
    } finally {
        delete process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE;
    }
});

test("7. Storage key reassignment or reservation mismatch is rejected before I/O", async () => {
    const mediaId = crypto.randomUUID();
    const otherMediaId = crypto.randomUUID();
    const objectKey = `posts/images/${mediaId}.webp`;

    const client = createMockDb({
        mediaRow: { id: mediaId, storage_provider: "r2", object_key: objectKey },
        reservations: [
            { storage_provider: "r2", object_key: objectKey, original_media_id: otherMediaId }
        ]
    });

    await assert.rejects(
        async () => {
            await verifyKeyReservation(client, {
                storageProvider: "r2",
                objectKey,
                mediaId
            });
        },
        (err) => {
            assert.equal(err.code, "STORAGE_KEY_REASSIGNMENT_DETECTED");
            return true;
        }
    );
});

test("8. Lease state machine transition matrix enforces valid transitions and rejects invalid ones", () => {
    const now = Date.now();
    const token = crypto.randomUUID();

    const sealed = { state: STATES.SEALED, token: null };

    // Valid: SEALED -> QUARANTINED
    const quarantined = change(sealed, "QUARANTINE", { now });
    assert.equal(quarantined.state, STATES.QUARANTINED);
    assert.equal(quarantined.token, null);

    // Valid: SEALED -> DELETING
    const deleting = change(sealed, "BEGIN_DELETE", { token, now });
    assert.equal(deleting.state, STATES.DELETING);
    assert.equal(deleting.token, token.toLowerCase());

    // Valid: DELETING -> DELETED
    const deleted = change(deleting, "MARK_DELETED", { token: token.toLowerCase(), now, objectAbsentVerified: true });
    assert.equal(deleted.state, STATES.DELETED);
    assert.equal(deleted.token, null);

    // Valid: DELETING -> UNCERTAIN
    const uncertain = change(deleting, "RECOVER_AMBIGUOUS", { token: token.toLowerCase(), now });
    assert.equal(uncertain.state, STATES.UNCERTAIN);
    assert.equal(uncertain.token, null);

    // INVALID: QUARANTINED -> DELETING
    assert.throws(
        () => change(quarantined, "BEGIN_DELETE", { token, now }),
        (err) => err.code === "MEDIA_DELETE_LEASE_REJECTED"
    );

    // INVALID: DELETING -> QUARANTINE
    assert.throws(
        () => change(deleting, "QUARANTINE", { now }),
        (err) => err.code === "MEDIA_DELETE_LEASE_REJECTED"
    );

    // INVALID: UNCERTAIN -> DELETING
    assert.throws(
        () => change(uncertain, "BEGIN_DELETE", { token, now }),
        (err) => err.code === "MEDIA_DELETE_LEASE_REJECTED"
    );

    // INVALID: DELETED -> DELETING
    assert.throws(
        () => change(deleted, "BEGIN_DELETE", { token, now }),
        (err) => err.code === "MEDIA_DELETE_LEASE_REJECTED"
    );
});

test("9. Physical deletion kill switch defaults closed and rejects un-fenced calls", async () => {
    // Ensure switch is undefined
    delete process.env.BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE;

    const mediaId = crypto.randomUUID();
    const objectKey = `posts/images/${mediaId}.webp`;
    const lease = createSealedLease({ mediaId, storageProvider: "r2", objectKey });
    const mockR2 = createMockR2();

    await assert.rejects(
        async () => {
            await executeHoldAwareR2Deletion({
                media: { id: mediaId, storage_provider: "r2", object_key: objectKey, size_bytes: 100, media_type: "image", mime_type: "image/webp" },
                lease,
                leaseToken: crypto.randomUUID(),
                storageAdapter: mockR2
            });
        },
        (err) => {
            assert.equal(err.code, "PHYSICAL_DELETION_DISABLED");
            return true;
        }
    );
});
