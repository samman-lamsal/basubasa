'use strict';
// Pre-populate dummy db entry in require.cache so offline tests never
// instantiate live pg Pool or require DB_HOST environment variables.
const dbPath = require.resolve('../backend/db');
require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: {
        query: async () => { throw new Error('Uninjected pool must not be used'); },
        end: async () => {},
        on: () => {}
    }
};

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');

const { runOnce } = require('../backend/scripts/mediaSafetyRunOnce.js');
const imageWorker = require('../backend/services/mediaSafetyWorker.js');
const videoWorker = require('../backend/services/mediaSafetyVideoWorker.js');
const { makeAttestedWorkerRead, composeProductionR2Reader } = require('../backend/services/r2ScannerWorkerComposition.js');
const { makeRestrictedReceiptReader, readAttestedR2BytesForScan } = require('../backend/services/r2ScannerAttestedBytes.js');

const IMAGE_ID = '11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const VIDEO_ID = '22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OWNER_ID = '99999999-cccc-4ccc-8ccc-cccccccccccc';

const validImageBytes = Buffer.concat([
    Buffer.from('RIFF'),
    Buffer.alloc(4),
    Buffer.from('WEBP'),
    Buffer.from('valid-scannable-image-content-bytes')
]);

const validVideoBytes = Buffer.concat([
    Buffer.alloc(4),
    Buffer.from('ftyp'),
    Buffer.alloc(32)
]);

function makeImageMedia(overrides = {}) {
    return {
        id: IMAGE_ID,
        owner_account_id: OWNER_ID,
        purpose: 'avatar',
        object_key: `avatars/${IMAGE_ID}.webp`,
        storage_provider: 'r2',
        status: 'ready',
        deleted_at: null,
        account_status: 'active',
        media_type: 'image',
        mime_type: 'image/webp',
        size_bytes: validImageBytes.length,
        ...overrides
    };
}

function makeVideoMedia(overrides = {}) {
    return {
        id: VIDEO_ID,
        owner_account_id: OWNER_ID,
        purpose: 'reel',
        object_key: `reels/videos/${VIDEO_ID}.mp4`,
        storage_provider: 'r2',
        status: 'ready',
        deleted_at: null,
        account_status: 'active',
        media_type: 'video',
        mime_type: 'video/mp4',
        size_bytes: validVideoBytes.length,
        ...overrides
    };
}

function createAttestedR2Fixture({
    mediaItem,
    bytes,
    etag = '"valid-etag-001"',
    tamperedBytes = null,
    tamperedEtag = null,
    toctouEtag = null,
    streamChunks = null,
    roleRowOverrides = {}
}) {
    const contentBytes = bytes;
    const expectedDigest = crypto.createHash('sha256').update(contentBytes).digest('hex');
    const bucketKind = mediaItem.media_type === 'image' ? 'images' : 'reels';

    const calls = {
        roleChecks: 0,
        receiptReads: 0,
        r2Head: 0,
        r2Get: 0
    };

    const workerPool = {
        connect: async () => ({
            query: async (sql, args) => {
                if (sql === 'BEGIN READ ONLY' || sql.startsWith('SET LOCAL ROLE') || sql === 'COMMIT') {
                    return { rowCount: 0 };
                }
                if (sql.includes('pg_catalog.pg_roles')) {
                    calls.roleChecks++;
                    return {
                        rowCount: 1,
                        rows: [{
                            role: 'basubasa_r2_scan_receipt_reader',
                            login: 'basubasa_r2_scan_receipt_login',
                            read_only: 'on',
                            rolcanlogin: false,
                            rolsuper: false,
                            rolcreatedb: false,
                            rolcreaterole: false,
                            rolreplication: false,
                            rolbypassrls: false,
                            ...roleRowOverrides
                        }]
                    };
                }
                if (sql.includes('public.basubasa_r2_upload_attempts_review_v1')) {
                    calls.receiptReads++;
                    assert.deepEqual(args, [mediaItem.id]);
                    return {
                        rowCount: 1,
                        rows: [{
                            media_id: mediaItem.id,
                            owner_account_id: mediaItem.owner_account_id,
                            bucket_kind: bucketKind,
                            object_key: mediaItem.object_key,
                            expected_bytes: contentBytes.length,
                            expected_sha256: expectedDigest,
                            content_type: mediaItem.mime_type,
                            observed_etag: etag
                        }]
                    };
                }
                throw new Error(`Unexpected receipt pool SQL: ${sql}`);
            },
            release: () => {}
        })
    };

    const webPool = {
        query: async () => {
            throw new Error('Web pool must never be queried for scanner receipts');
        }
    };

    const r2 = {
        headObject: async ({ kind, key }) => {
            calls.r2Head++;
            assert.equal(kind, bucketKind);
            assert.equal(key, mediaItem.object_key);
            const returnedEtag = (calls.r2Head > 1 && toctouEtag) ? toctouEtag : (tamperedEtag || etag);
            return {
                ContentLength: contentBytes.length,
                ContentType: mediaItem.mime_type,
                ETag: returnedEtag
            };
        },
        getObject: async ({ kind, key, ifMatch }) => {
            calls.r2Get++;
            assert.equal(kind, bucketKind);
            assert.equal(key, mediaItem.object_key);
            assert.equal(ifMatch, etag);
            const returnedBytes = tamperedBytes || contentBytes;
            return {
                ContentLength: returnedBytes.length,
                ContentType: mediaItem.mime_type,
                ETag: etag,
                Body: Readable.from(streamChunks || [returnedBytes])
            };
        }
    };

    const readVerifiedR2Bytes = makeAttestedWorkerRead({ workerPool, webPool, r2 });
    return { calls, readVerifiedR2Bytes, workerPool, webPool, r2 };
}

function createMockDb({
    imageMedia = makeImageMedia(),
    videoMedia = makeVideoMedia(),
    initialAttempts = 0
} = {}) {
    const calls = {
        queries: [],
        claims: [],
        updates: [],
        recoveries: []
    };

    const leaseTimestamp = '2026-10-28T12:00:00.000Z';

    const db = {
        query: async (sql, params = []) => {
            calls.queries.push({ sql, params });
            if(sql.includes('FROM pg_trigger t'))return {rowCount:1,rows:[{n:2}]};

            // Lease recovery
            if (sql.includes('WITH exhausted AS')) {
                calls.recoveries.push({ sql, params });
                return { rowCount: 0, rows: [] };
            }

            // Image claim
            if (sql.includes('WITH picked AS') && sql.includes("safety_media.media_type = 'image'")) {
                const allowAttestedR2 = params[0] === true;
                calls.claims.push({ type: 'image', allowAttestedR2 });
                if (!allowAttestedR2 && imageMedia.storage_provider === 'r2') {
                    return { rowCount: 0, rows: [] };
                }
                return {
                    rowCount: 1,
                    rows: [{
                        media_id: imageMedia.id,
                        attempts: initialAttempts + 1,
                        lease_expires_at: leaseTimestamp
                    }]
                };
            }

            // Video claim
            if (sql.includes('WITH picked AS') && sql.includes("m.media_type = 'video'")) {
                const allowAttestedR2 = params[0] === true;
                calls.claims.push({ type: 'video', allowAttestedR2 });
                if (!allowAttestedR2 && videoMedia.storage_provider === 'r2') {
                    return { rowCount: 0, rows: [] };
                }
                return {
                    rowCount: 1,
                    rows: [{
                        media_id: videoMedia.id,
                        attempts: initialAttempts + 1,
                        lease_expires_at: leaseTimestamp
                    }]
                };
            }

            // Persist scan or failure update
            if (sql.includes('UPDATE media_safety_jobs')) {
                calls.updates.push({ sql, params });
                return { rowCount: 1, rows: [] };
            }

            // Image media fetch
            if (sql.includes('SELECT') && sql.includes('FROM media_assets m') && params[0] === imageMedia.id) {
                return { rowCount: 1, rows: [{ ...imageMedia }] };
            }

            // Video media fetch
            if (sql.includes('SELECT') && sql.includes('FROM media_assets m') && params[0] === videoMedia.id) {
                return { rowCount: 1, rows: [{ ...videoMedia }] };
            }

            throw new Error(`Unhandled SQL in mockDb: ${sql.slice(0, 120)}`);
        }
    };

    return { db, calls };
}

const nullLogger = Object.freeze({
    log() {},
    warn() {},
    error() {}
});

async function withTestAcceptance(fn) {
    const origEnv = process.env.NODE_ENV;
    const origFlag = process.env.BASUBASA_EXPLICIT_LOCAL_SCANNER_ACCEPTANCE;
    process.env.NODE_ENV = 'test';
    process.env.BASUBASA_EXPLICIT_LOCAL_SCANNER_ACCEPTANCE = 'YES';
    try {
        return await fn();
    } finally {
        if (origEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = origEnv;
        if (origFlag === undefined) delete process.env.BASUBASA_EXPLICIT_LOCAL_SCANNER_ACCEPTANCE;
        else process.env.BASUBASA_EXPLICIT_LOCAL_SCANNER_ACCEPTANCE = origFlag;
    }
}

// ============================================================================
// TESTS
// ============================================================================

test('1. Default scheduled cron runOnce() preserves fail-closed behavior: R2 claims remain unadmitted', async () => {
    // When run without arguments or verified reader, R2 jobs must NOT be claimed
    const { db, calls } = createMockDb({
        imageMedia: makeImageMedia({ storage_provider: 'r2' }),
        videoMedia: makeVideoMedia({ storage_provider: 'r2' })
    });

    const workers = {
        image: {
            runOne: (opts = {}) => imageWorker.runOne({ db, ...opts })
        },
        video: {
            runOne: (opts = {}) => videoWorker.runOne({ db, ...opts })
        }
    };

    // runOnce with no readVerifiedR2Bytes
    const result = await runOnce({ workers, logger: nullLogger });

    assert.deepEqual(result, { attempts: 4, failed: 0 });
    // 3 image claims + 1 video claim, all with allowAttestedR2 = false
    assert.equal(calls.claims.length, 4);
    for (const claim of calls.claims) {
        assert.equal(claim.allowAttestedR2, false);
    }
    // No R2 media was fetched or scanned
    assert.equal(calls.updates.length, 0);
});

test('2. runOnce({ workers, readVerifiedR2Bytes }) invokes real worker entrypoint and processes attested R2 images and videos', async () => {
    await withTestAcceptance(async () => {
        const imageMedia = makeImageMedia();
        const videoMedia = makeVideoMedia();

        const imageFx = createAttestedR2Fixture({ mediaItem: imageMedia, bytes: validImageBytes });
        const videoFx = createAttestedR2Fixture({ mediaItem: videoMedia, bytes: validVideoBytes });

        // Composite reader dispatching by media type
        const compositeReader = async (m) => {
            if (m.media_type === 'image') return imageFx.readVerifiedR2Bytes(m);
            if (m.media_type === 'video') return videoFx.readVerifiedR2Bytes(m);
            throw new Error(`Unexpected media type: ${m.media_type}`);
        };

        const { db, calls } = createMockDb({ imageMedia, videoMedia });

        let imageModerateCalls = 0;
        const mockModerate = async (buf, mime) => {
            imageModerateCalls++;
            assert.ok(Buffer.isBuffer(buf));
            assert.equal(mime, 'image/webp');
            return {
                decision: 'candidate_clear',
                flagged: false,
                categories: { sexual: false, violence: false },
                model: 'omni-moderation-latest'
            };
        };

        let videoScanCalls = 0;
        const mockScanVideo = async (m, reader) => {
            try {
                videoScanCalls++;
                const buf = await reader(m);
                const digest = crypto.createHash('sha256').update(buf).digest('hex');
                return {
                    content_sha256: digest,
                    scan_type: 'sampled_video_frames', triggered_categories: [],
                    frames_scanned: 4,
                    sampling_interval_seconds: 1,
                    review_frame_numbers: [],
                    further_review_required: true
                };
            } catch (err) {
                console.error("MOCK_SCAN_VIDEO_ERR:", err);
                throw err;
            }
        };

        const workers = {
            image: {
                runOne: (opts = {}) => imageWorker.runOne({
                    db,
                    moderateImage: mockModerate,
                    ...opts
                })
            },
            video: {
                runOne: (opts = {}) => videoWorker.runOne({
                    db,
                    scanVideoImpl: mockScanVideo,
                    ...opts
                })
            }
        };

        const result = await runOnce({
            workers,
            readVerifiedR2Bytes: compositeReader,
            logger: nullLogger
        });

        assert.deepEqual(result, { attempts: 4, failed: 0 });

        // 3 image attempts were run, all with allowAttestedR2 = true
        // 1 video attempt was run, with allowAttestedR2 = true
        assert.equal(calls.claims.length, 4);
        for (const claim of calls.claims) {
            assert.equal(claim.allowAttestedR2, true);
        }

        assert.equal(imageModerateCalls, 3);
        assert.equal(videoScanCalls, 1);

        // Verification of image scan persistence: status 'clear', FOR SHARE OF m, a
        const imageUpdates = calls.updates.filter(u => u.params.includes(IMAGE_ID));
        assert.equal(imageUpdates.length, 3);
        for (const update of imageUpdates) {
            assert.match(update.sql, /FOR SHARE OF m, a/);
            assert.equal(update.params[2], 'clear'); // status $3
            assert.equal(update.params[3], 'omni-moderation-latest'); // model $4
            const summary = JSON.parse(update.params[4]);
            assert.equal(typeof summary.content_sha256, 'string');
            assert.equal(summary.content_sha256.length, 64);
        }

        // Verification of video scan persistence: status 'review', FOR SHARE OF m, a
        const videoUpdates = calls.updates.filter(u => u.params.includes(VIDEO_ID));
        assert.equal(videoUpdates.length, 1);
        assert.match(videoUpdates[0].sql, /FOR SHARE OF m, a/);
        assert.match(videoUpdates[0].sql, /status = 'review'/);
        const videoSummary = JSON.parse(videoUpdates[0].params[2]);
        assert.equal(videoSummary.further_review_required, true);
        assert.equal(typeof videoSummary.content_sha256, 'string');
        assert.equal(videoSummary.content_sha256.length, 64);
    });
});

test('3. runOnce({ readVerifiedR2Bytes }) fails closed with R2_SCANNER_NOT_RELEASED in production or without explicit local acceptance', async () => {
    const dummyReader = async () => Buffer.alloc(1);

    // Production mode
    const origEnv = process.env.NODE_ENV;
    const origFlag = process.env.BASUBASA_EXPLICIT_LOCAL_SCANNER_ACCEPTANCE;
    try {
        process.env.NODE_ENV = 'production';
        process.env.BASUBASA_EXPLICIT_LOCAL_SCANNER_ACCEPTANCE = 'YES';
        await assert.rejects(
            runOnce({ readVerifiedR2Bytes: dummyReader, logger: nullLogger }),
            (err) => err.code === 'R2_SCANNER_NOT_RELEASED'
        );

        // Test mode but missing explicit acceptance flag
        process.env.NODE_ENV = 'test';
        process.env.BASUBASA_EXPLICIT_LOCAL_SCANNER_ACCEPTANCE = 'NO';
        await assert.rejects(
            runOnce({ readVerifiedR2Bytes: dummyReader, logger: nullLogger }),
            (err) => err.code === 'R2_SCANNER_NOT_RELEASED'
        );

        delete process.env.BASUBASA_EXPLICIT_LOCAL_SCANNER_ACCEPTANCE;
        await assert.rejects(
            runOnce({ readVerifiedR2Bytes: dummyReader, logger: nullLogger }),
            (err) => err.code === 'R2_SCANNER_NOT_RELEASED'
        );
    } finally {
        if (origEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = origEnv;
        if (origFlag === undefined) delete process.env.BASUBASA_EXPLICIT_LOCAL_SCANNER_ACCEPTANCE;
        else process.env.BASUBASA_EXPLICIT_LOCAL_SCANNER_ACCEPTANCE = origFlag;
    }
});

test('4. runOnce fails closed with R2_SCANNER_UNTRUSTED_READER if readVerifiedR2Bytes is not a function', async () => {
    await withTestAcceptance(async () => {
        await assert.rejects(
            runOnce({ readVerifiedR2Bytes: 'untrusted-reader-string', logger: nullLogger }),
            (err) => err.code === 'R2_SCANNER_UNTRUSTED_READER'
        );
    });
});

test('5. runOnce fails closed with R2_SCANNER_INVALID_WORKERS if workers object is invalid', async () => {
    await withTestAcceptance(async () => {
        await assert.rejects(
            runOnce({ workers: { image: {} }, logger: nullLogger }),
            (err) => err.code === 'R2_SCANNER_INVALID_WORKERS'
        );
        await assert.rejects(
            runOnce({ workers: { image: { runOne: () => {} }, video: {} }, logger: nullLogger }),
            (err) => err.code === 'R2_SCANNER_INVALID_WORKERS'
        );
    });
});

test('6. Fail-closed on content SHA-256 digest mismatch (byte substitution tampering)', async () => {
    await withTestAcceptance(async () => {
        const imageMedia = makeImageMedia();
        const tampered = Buffer.alloc(validImageBytes.length, 0x5a); // same size, different content

        const imageFx = createAttestedR2Fixture({
            mediaItem: imageMedia,
            bytes: validImageBytes,
            tamperedBytes: tampered
        });

        const { db, calls } = createMockDb({ imageMedia });

        let moderateInvoked = false;
        const mockModerate = async () => {
            moderateInvoked = true;
        };

        const workers = {
            image: {
                runOne: (opts = {}) => imageWorker.runOne({
                    db,
                    moderateImage: mockModerate,
                    ...opts
                })
            },
            video: {
                runOne: async () => {}
            }
        };

        await assert.rejects(
            runOnce({
                workers,
                readVerifiedR2Bytes: imageFx.readVerifiedR2Bytes,
                logger: nullLogger
            }),
            (err) => err.code === 'ModerationCyclePartialFailure'
        );

        // Byte tampering was caught at the attested reader boundary before reaching moderation!
        assert.equal(moderateInvoked, false);

        // Failure was persisted as retryable error
        const updates = calls.updates.filter(u => u.params.includes(IMAGE_ID));
        assert.ok(updates.length > 0);
        assert.equal(updates[0].params[2], 'error'); // status $3
    });
});

test('7. Fail-closed on ETag mismatch (concurrent object replacement)', async () => {
    await withTestAcceptance(async () => {
        const imageMedia = makeImageMedia();
        const imageFx = createAttestedR2Fixture({
            mediaItem: imageMedia,
            bytes: validImageBytes,
            tamperedEtag: '"different-etag"'
        });

        const { db } = createMockDb({ imageMedia });
        let moderateInvoked = false;

        const workers = {
            image: {
                runOne: (opts = {}) => imageWorker.runOne({
                    db,
                    moderateImage: async () => { moderateInvoked = true; },
                    ...opts
                })
            },
            video: {
                runOne: async () => {}
            }
        };

        await assert.rejects(
            runOnce({
                workers,
                readVerifiedR2Bytes: imageFx.readVerifiedR2Bytes,
                logger: nullLogger
            }),
            (err) => err.code === 'ModerationCyclePartialFailure'
        );

        assert.equal(moderateInvoked, false);
    });
});

test('8. Quota deferral (DailyModerationCapReached) resets job to queued for next UTC day without consuming attempts', async () => {
    await withTestAcceptance(async () => {
        const imageMedia = makeImageMedia();
        const imageFx = createAttestedR2Fixture({ mediaItem: imageMedia, bytes: validImageBytes });
        const { db, calls } = createMockDb({ imageMedia });

        const quotaError = new Error('Daily moderation cap reached');
        quotaError.code = 'DailyModerationCapReached';

        const workers = {
            image: {
                runOne: (opts = {}) => imageWorker.runOne({
                    db,
                    moderateImage: async () => { throw quotaError; },
                    ...opts
                })
            },
            video: {
                runOne: async () => {}
            }
        };

        const result = await runOnce({
            workers,
            readVerifiedR2Bytes: imageFx.readVerifiedR2Bytes,
            logger: nullLogger
        });

        assert.deepEqual(result, { attempts: 4, failed: 0 });

        // Quota deferral update occurred: status reset to 'queued', attempts decremented
        const quotaUpdates = calls.updates.filter(u => u.sql.includes('DailyModerationCapReached'));
        assert.equal(quotaUpdates.length, 3);
        for (const update of quotaUpdates) {
            assert.match(update.sql, /status = 'queued'/);
            assert.match(update.sql, /attempts = GREATEST\(0, attempts - 1\)/);
            assert.match(update.sql, /last_error_code = 'DailyModerationCapReached'/);
        }
    });
});

test('9. Retry exhaustion (attempts >= 3) holds media in review status without publication', async () => {
    await withTestAcceptance(async () => {
        const imageMedia = makeImageMedia();
        const imageFx = createAttestedR2Fixture({ mediaItem: imageMedia, bytes: validImageBytes });
        // initialAttempts = 2, so claim will make attempts = 3 (terminal)
        const { db, calls } = createMockDb({ imageMedia, initialAttempts: 2 });

        const scanError = new Error('Internal scanner parsing fault');
        scanError.code = 'ScannerParsingFault';

        const workers = {
            image: {
                runOne: (opts = {}) => imageWorker.runOne({
                    db,
                    moderateImage: async () => { throw scanError; },
                    ...opts
                })
            },
            video: {
                runOne: async () => {}
            }
        };

        await assert.rejects(
            runOnce({
                workers,
                readVerifiedR2Bytes: imageFx.readVerifiedR2Bytes,
                logger: nullLogger
            }),
            (err) => err.code === 'ModerationCyclePartialFailure'
        );

        // Terminal exhaustion held for human review
        const updates = calls.updates.filter(u => u.params.includes(IMAGE_ID));
        assert.ok(updates.length > 0);
        for (const update of updates) {
            assert.equal(update.params[2], 'review'); // status = 'review', not 'error' and never 'clear'
        }
    });
});

test('10. Worker SQL never grants publication; database enforcement may revoke it', async () => {
    await withTestAcceptance(async () => {
        const imageMedia = makeImageMedia();
        const videoMedia = makeVideoMedia();
        const imageFx = createAttestedR2Fixture({ mediaItem: imageMedia, bytes: validImageBytes });
        const videoFx = createAttestedR2Fixture({ mediaItem: videoMedia, bytes: validVideoBytes });

        const compositeReader = async (m) => {
            if (m.media_type === 'image') return imageFx.readVerifiedR2Bytes(m);
            if (m.media_type === 'video') return videoFx.readVerifiedR2Bytes(m);
            throw new Error(`Unexpected media type: ${m.media_type}`);
        };

        const { db, calls } = createMockDb({ imageMedia, videoMedia });

        const workers = {
            image: {
                runOne: (opts = {}) => imageWorker.runOne({
                    db,
                    moderateImage: async () => ({
                        decision: 'candidate_clear',
                        flagged: false,
                        categories: {},
                        model: 'omni-moderation-latest'
                    }),
                    ...opts
                })
            },
            video: {
                runOne: (opts = {}) => videoWorker.runOne({
                    db,
                    scanVideoImpl: async (m, reader) => ({
                        content_sha256: crypto.createHash('sha256').update(await reader(m)).digest('hex'),
                        scan_type: 'sampled_video_frames', triggered_categories: [],
                        frames_scanned: 2,
                        sampling_interval_seconds: 1,
                        review_frame_numbers: [],
                        further_review_required: true
                    }),
                    ...opts
                })
            }
        };

        await runOnce({
            workers,
            readVerifiedR2Bytes: compositeReader,
            logger: nullLogger
        });

        // Verify that NO query modified media_assets table
        for (const query of calls.queries) {
            assert.doesNotMatch(query.sql, /UPDATE\s+media_assets/i);
            assert.doesNotMatch(query.sql, /DELETE\s+FROM\s+media_assets/i);
            assert.doesNotMatch(query.sql, /public_delivery_status/i);
        }
    });
});

test('11. composeProductionR2Reader({ workerPool, webPool, r2 }) creates a verified reader that passes attestation', async () => {
    const imageMedia = makeImageMedia();
    const fx = createAttestedR2Fixture({ mediaItem: imageMedia, bytes: validImageBytes });
    const reader = composeProductionR2Reader({
        workerPool: fx.workerPool,
        webPool: fx.webPool,
        r2: fx.r2
    });
    assert.equal(typeof reader, 'function');
    const bytes = await reader(imageMedia);
    assert.ok(Buffer.isBuffer(bytes));
    assert.equal(bytes.length, validImageBytes.length);
    assert.equal(fx.calls.roleChecks, 1);
    assert.equal(fx.calls.receiptReads, 1);
    assert.equal(fx.calls.r2Head, 2);
    assert.equal(fx.calls.r2Get, 1);
});

test('12. Production cutover enabled (BASUBASA_R2_SCANNER_ENABLED === "1") fails closed if receipt credentials missing', async () => {
    const origCutover = process.env.BASUBASA_R2_SCANNER_ENABLED;
    const origPass1 = process.env.BASUBASA_SCANNER_RECEIPT_DB_PASSWORD;
    const origPass2 = process.env.DB_RECEIPT_PASSWORD;
    try {
        process.env.BASUBASA_R2_SCANNER_ENABLED = '1';
        delete process.env.BASUBASA_SCANNER_RECEIPT_DB_PASSWORD;
        delete process.env.DB_RECEIPT_PASSWORD;

        // Calling composeProductionR2Reader directly with missing receipt credentials fails closed
        assert.throws(
            () => composeProductionR2Reader({ logger: nullLogger }),
            (err) => err.code === 'R2_SCANNER_RECEIPT_CONFIG_MISSING'
        );

        // Calling runOnce without arguments (normal scheduled cron entrypoint) fails closed
        const workers = {
            image: { runOne: async () => {} },
            video: { runOne: async () => {} }
        };
        await assert.rejects(
            runOnce({ workers, logger: nullLogger }),
            (err) => err.code === 'R2_SCANNER_RECEIPT_CONFIG_MISSING'
        );
    } finally {
        if (origCutover === undefined) delete process.env.BASUBASA_R2_SCANNER_ENABLED;
        else process.env.BASUBASA_R2_SCANNER_ENABLED = origCutover;
        if (origPass1 !== undefined) process.env.BASUBASA_SCANNER_RECEIPT_DB_PASSWORD = origPass1;
        if (origPass2 !== undefined) process.env.DB_RECEIPT_PASSWORD = origPass2;
    }
});

test('13. Canonical bucket/key binding rejection fails closed before remote I/O', async () => {
    const validFx = createAttestedR2Fixture({ mediaItem: makeImageMedia(), bytes: validImageBytes });

    // Path traversal in object key
    const traversalMedia = makeImageMedia({ object_key: 'avatars/../secrets.webp' });
    await assert.rejects(
        validFx.readVerifiedR2Bytes(traversalMedia),
        (err) => err.code === 'R2_SCANNER_CONTENT_NOT_ATTESTED'
    );

    // Mismatched prefix
    const wrongPrefixMedia = makeImageMedia({ object_key: 'uploads/avatars/test.webp' });
    await assert.rejects(
        validFx.readVerifiedR2Bytes(wrongPrefixMedia),
        (err) => err.code === 'R2_SCANNER_CONTENT_NOT_ATTESTED'
    );

    // Storage provider not r2
    const nonR2Media = makeImageMedia({ storage_provider: 's3' });
    await assert.rejects(
        validFx.readVerifiedR2Bytes(nonR2Media),
        (err) => err.code === 'R2_SCANNER_CONTENT_NOT_ATTESTED'
    );

    // Invalid UUID
    const nonUuidMedia = makeImageMedia({ id: 'not-a-valid-uuid' });
    await assert.rejects(
        validFx.readVerifiedR2Bytes(nonUuidMedia),
        (err) => err.code === 'R2_SCANNER_CONTENT_NOT_ATTESTED'
    );

    // Zero remote I/O or receipt reads performed for invalid bindings
    assert.equal(validFx.calls.r2Head, 0);
    assert.equal(validFx.calls.r2Get, 0);
    assert.equal(validFx.calls.receiptReads, 0);
});

test('14. Oversized object rejection (image > 8MB, reel > 50MB) fails closed before or during stream', async () => {
    const imageFx = createAttestedR2Fixture({ mediaItem: makeImageMedia(), bytes: validImageBytes });

    // Image declared > 8,000,000 bytes
    const oversizedImage = makeImageMedia({ size_bytes: 8_000_001 });
    await assert.rejects(
        imageFx.readVerifiedR2Bytes(oversizedImage),
        (err) => err.code === 'R2_SCANNER_CONTENT_NOT_ATTESTED'
    );

    // Reel declared > 50,000,000 bytes
    const oversizedReel = makeVideoMedia({ size_bytes: 50_000_001 });
    await assert.rejects(
        imageFx.readVerifiedR2Bytes(oversizedReel),
        (err) => err.code === 'R2_SCANNER_CONTENT_NOT_ATTESTED'
    );

    // Stream chunk exceeding declared size
    const imageDeclaredSmall = makeImageMedia({ size_bytes: 10 });
    const chunkFx = createAttestedR2Fixture({
        mediaItem: imageDeclaredSmall,
        bytes: Buffer.alloc(10, 'a'),
        streamChunks: [Buffer.alloc(100, 'a')]
    });
    await assert.rejects(
        chunkFx.readVerifiedR2Bytes(imageDeclaredSmall),
        (err) => err.code === 'R2_SCANNER_CONTENT_NOT_ATTESTED'
    );
});

test('15. Truncated stream (count < bytes) fails closed without returning bytes or calling moderation', async () => {
    const imageMedia = makeImageMedia();
    const truncatedFx = createAttestedR2Fixture({
        mediaItem: imageMedia,
        bytes: validImageBytes,
        streamChunks: [validImageBytes.subarray(0, 10)]
    });

    await assert.rejects(
        truncatedFx.readVerifiedR2Bytes(imageMedia),
        (err) => err.code === 'R2_SCANNER_CONTENT_NOT_ATTESTED'
    );
});

test('16. TOCTOU object replacement during download fails closed with R2_SCANNER_CONTENT_NOT_ATTESTED', async () => {
    const imageMedia = makeImageMedia();
    const toctouFx = createAttestedR2Fixture({
        mediaItem: imageMedia,
        bytes: validImageBytes,
        etag: '"etag-version-1"',
        toctouEtag: '"etag-version-2-replaced"'
    });

    await assert.rejects(
        toctouFx.readVerifiedR2Bytes(imageMedia),
        (err) => err.code === 'R2_SCANNER_CONTENT_NOT_ATTESTED'
    );

    // Initial HEAD and GET succeeded, secondary HEAD caught the replacement
    assert.equal(toctouFx.calls.r2Head, 2);
    assert.equal(toctouFx.calls.r2Get, 1);
});

test('17. Database receipt role violation in pg_roles fails closed with R2_SCANNER_RECEIPT_ROLE_REQUIRED', async () => {
    const imageMedia = makeImageMedia();

    // Privileged superuser role
    const superuserFx = createAttestedR2Fixture({
        mediaItem: imageMedia,
        bytes: validImageBytes,
        roleRowOverrides: { rolsuper: true }
    });
    await assert.rejects(
        superuserFx.readVerifiedR2Bytes(imageMedia),
        (err) => err.code === 'R2_SCANNER_RECEIPT_ROLE_REQUIRED'
    );

    // Role can login directly
    const loginFx = createAttestedR2Fixture({
        mediaItem: imageMedia,
        bytes: validImageBytes,
        roleRowOverrides: { rolcanlogin: true }
    });
    await assert.rejects(
        loginFx.readVerifiedR2Bytes(imageMedia),
        (err) => err.code === 'R2_SCANNER_RECEIPT_ROLE_REQUIRED'
    );

    // Role bypasses RLS
    const bypassFx = createAttestedR2Fixture({
        mediaItem: imageMedia,
        bytes: validImageBytes,
        roleRowOverrides: { rolbypassrls: true }
    });
    await assert.rejects(
        bypassFx.readVerifiedR2Bytes(imageMedia),
        (err) => err.code === 'R2_SCANNER_RECEIPT_ROLE_REQUIRED'
    );

    // Identical pools violation
    assert.throws(
        () => makeRestrictedReceiptReader({
            workerPool: superuserFx.workerPool,
            webPool: superuserFx.workerPool
        }),
        (err) => err.code === 'R2_SCANNER_RECEIPT_ROLE_REQUIRED'
    );
});
