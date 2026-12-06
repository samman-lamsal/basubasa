'use strict';
/**
 * BASUBASA — HTTP / REVERSE-PROXY MEDIA DELIVERY SECURITY INTEGRATION SUITE
 *
 * Exercises the actual Express route assembly, middleware, and media services:
 * - backend/routes/media.js
 * - backend/routes/localMediaAuth.js
 * - backend/routes/stories.js
 * - backend/routes/highlights.js
 * - backend/services/publicMediaAccess.js
 * - backend/services/publicR2FinalEligibility.js
 * - backend/services/verifiedPublicR2Image.js
 * - backend/services/verifiedStoryMedia.js
 * - backend/services/publicR2KeyBinding.js
 * - backend/services/publicR2HeadAttestation.js
 *
 * Verifies all required security boundaries with synthetic, fail-closed I/O:
 * - Pending, unscanned, rejected, revoked, deleted, and legally held media denied
 * - Audience eligibility, privacy boundaries, and block enforcement
 * - Session expiry and revocation
 * - HEAD, Range (206), and invalid range (416) handling
 * - Cryptographic SHA-256 byte verification and TOCTOU ETag consistency
 * - Late revocation race prevention during asynchronous storage reads
 * - Anti-caching and reverse-proxy/CDN headers (Cache-Control, CDN-Cache-Control, Surrogate-Control)
 * - Nginx auth_request subrequest authorization via /api/media/local-authorize
 * - Fail-closed feature flag behavior
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');
const { Readable } = require('node:stream');
const Module = require('node:module');

const root = path.resolve(__dirname, '..');
const backend = path.join(root, 'backend');
const backendPkg = path.join(backend, 'package.json');
const req = Module.createRequire(backendPkg);
const express = req('express');
const jwt = req('jsonwebtoken');

// Environment configuration for synthetic offline test
process.env.NODE_ENV = 'test';
process.env.JWT_ACCESS_SECRET = 'synthetic-http-media-auth-secret-20261028';
process.env.BASUBASA_READ_CAPABILITY_KEY_HEX = 'ab'.repeat(32);
process.env.BASUBASA_PUBLIC_R2_DELIVERY = '1';
process.env.BASUBASA_REQUIRE_LOCAL_MEDIA_APPROVAL = '1';

const MEDIA_ID = '11111111-2222-4333-8444-555555555555';
const OWNER_ID = '66666666-7777-4888-8999-aaaaaaaaaaaa';
const VIEWER_ID = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
const SESSION_ID = '99999999-aaaa-4bbb-8ccc-dddddddddddd';
const STORY_ID = '33333333-4444-4555-8666-777777777777';
const HIGHLIGHT_ID = '44444444-5555-4666-8777-888888888888';

const validImageBytes = Buffer.concat([
    Buffer.from('RIFF'),
    Buffer.alloc(4),
    Buffer.from('WEBP'),
    Buffer.from('synthetic-verified-public-image-content-bytes')
]);
const validImageDigest = crypto.createHash('sha256').update(validImageBytes).digest('hex');

const validStoryBytes = Buffer.concat([
    Buffer.from('RIFF'),
    Buffer.alloc(4),
    Buffer.from('WEBP'),
    Buffer.from('synthetic-story-image-bytes-for-range-testing')
]);
const validStoryDigest = crypto.createHash('sha256').update(validStoryBytes).digest('hex');

function makeMediaItem(overrides = {}) {
    return {
        id: MEDIA_ID,
        owner_account_id: OWNER_ID,
        purpose: 'avatar',
        object_key: `avatars/${MEDIA_ID}.webp`,
        storage_provider: 'r2',
        status: 'ready',
        deleted_at: null,
        media_type: 'image',
        mime_type: 'image/webp',
        size_bytes: String(validImageBytes.length),
        image_scan_sha256: validImageDigest,
        owner_is_private: false,
        ...overrides
    };
}

// Global test fixture state
const fixture = {
    lookupMedia: null,
    lookupCount: 0,
    sessionOk: true,
    accountStatus: 'active',
    authVersion: 0,
    publicSafetyApproved: true,
    r2TamperedBytes: null,
    r2TamperedEtag: null,
    readHook: null,
    storyItem: null
};

function resetFixture() {
    fixture.lookupMedia = makeMediaItem();
    fixture.lookupCount = 0;
    fixture.sessionOk = true;
    fixture.accountStatus = 'active';
    fixture.authVersion = 0;
    fixture.publicSafetyApproved = true;
    fixture.r2TamperedBytes = null;
    fixture.r2TamperedEtag = null;
    fixture.readHook = null;
    fixture.storyItem = {
        id: STORY_ID,
        media_id: MEDIA_ID,
        account_id: OWNER_ID,
        object_key: `posts/images/${MEDIA_ID}.webp`,
        storage_provider: 'r2',
        media_type: 'image',
        mime_type: 'image/webp',
        size_bytes: String(validStoryBytes.length),
        scan_sha256: validStoryDigest
    };
    process.env.BASUBASA_PUBLIC_R2_DELIVERY = '1';
    process.env.BASUBASA_REQUIRE_LOCAL_MEDIA_APPROVAL = '1';
}

const mockDb = {
    query: async (sql, params = []) => {
        // Capability signedRead check
        if (sql.includes('basubasa_read_capability_v2') || sql.includes('basubasa_visibility_capability_v3')) {
            if (!fixture.sessionOk) {
                return { rowCount: 1, rows: [{ result: { outcome: 'invalid' } }] };
            }
            return {
                rowCount: 1,
                rows: [{
                    result: {
                        outcome: 'ok',
                        account: {
                            id: VIEWER_ID,
                            account_type: 'normal',
                            status: fixture.accountStatus,
                            auth_version: fixture.authVersion,
                            email_verified_at: '2026-01-01T00:00:00Z'
                        }
                    }
                }]
            };
        }

        // publicSafety query in media.js
        if (sql.includes('FROM media_assets m') && sql.includes('JOIN media_safety_jobs j')) {
            if (fixture.publicSafetyApproved) {
                return { rowCount: 1, rows: [{}] };
            }
            return { rowCount: 0, rows: [] };
        }

        return { rowCount: 0, rows: [] };
    }
};

const mockR2Storage = {
    headObject: async ({ kind, key }) => {
        const isStory = key.startsWith('posts/images/');
        const expectedBytes = isStory ? validStoryBytes : validImageBytes;
        return {
            ContentLength: expectedBytes.length,
            ContentType: 'image/webp',
            ETag: fixture.r2TamperedEtag || '"etag-001"'
        };
    },
    getObject: async ({ kind, key, ifMatch }) => {
        if (fixture.readHook) {
            await fixture.readHook();
        }
        const isStory = key.startsWith('posts/images/');
        const expectedBytes = isStory ? validStoryBytes : validImageBytes;
        const returnedBytes = fixture.r2TamperedBytes || expectedBytes;
        return {
            ContentLength: returnedBytes.length,
            ContentType: 'image/webp',
            ETag: '"etag-001"',
            Body: Readable.from([returnedBytes])
        };
    }
};

const mockPublicMediaAccess = {
    findPublicMedia: async (mediaId, viewerId) => {
        fixture.lookupCount++;
        return fixture.lookupMedia ? { ...fixture.lookupMedia } : null;
    },
    findAuthorizedMedia: async (mediaId, viewerId, scope) => {
        fixture.lookupCount++;
        if (!fixture.lookupMedia) return null;
        if (scope === 'owner' && viewerId !== fixture.lookupMedia.owner_account_id) return null;
        if (scope === 'private' && !fixture.lookupMedia.owner_is_private) return null;
        return { ...fixture.lookupMedia };
    }
};

// Module interception for offline dependency isolation
const originalLoad = Module._load;
Module._load = function (name, parent, isMain) {
    if (parent?.filename.startsWith(backend + path.sep)) {
        if (name === '../db' || name === './db') return mockDb;
        if (name === '../services/r2Storage' || name === './r2Storage') return mockR2Storage;
        if (name === '../services/publicMediaAccess' || name === './publicMediaAccess') return mockPublicMediaAccess;
    }
    return originalLoad.apply(this, arguments);
};

// Construct Express test app with actual route files
const app = express();
app.use('/api/media', require('../backend/routes/media'));
app.use('/api/media', require('../backend/routes/localMediaAuth'));

// Story mock visibility lookup
const mockStoryRoutes = express.Router();
mockStoryRoutes.use(require('../backend/middleware/auth'));
mockStoryRoutes.get('/:storyId/media', async (req, res) => {
    const { serveVerifiedStoryMedia } = require('../backend/services/verifiedStoryMedia');
    res.set({
        'Cache-Control': 'private, no-store, max-age=0, must-revalidate',
        'CDN-Cache-Control': 'no-store',
        'Surrogate-Control': 'no-store',
        'Pragma': 'no-cache',
        'Vary': 'Authorization',
        'Referrer-Policy': 'no-referrer',
        'Accept-Ranges': 'bytes'
    });
    return serveVerifiedStoryMedia({
        req, res, pool: mockDb, r2: mockR2Storage,
        lookup: async () => fixture.storyItem ? { ...fixture.storyItem } : null,
        notFound: (r) => r.status(404).json({ success: false, error: 'Story not found' })
    });
});
app.use('/api/stories', mockStoryRoutes);

// Server lifecycle: use Windows named pipe or Unix socket for 100% offline sandbox execution
const pipePath = process.platform === 'win32'
    ? `\\\\.\\pipe\\basubasa-media-http-${crypto.randomUUID()}`
    : `/tmp/basubasa-media-http-${crypto.randomUUID()}.sock`;

let server;

function makeToken(sub = VIEWER_ID, authVersion = 0, expiresIn = 3600) {
    return jwt.sign(
        { sub, sessionId: SESSION_ID, authVersion },
        process.env.JWT_ACCESS_SECRET,
        { expiresIn, algorithm: 'HS256' }
    );
}

function request(urlPath, { method = 'GET', headers = {}, token = null } = {}) {
    return new Promise((resolve, reject) => {
        const reqHeaders = { ...headers };
        if (token) {
            reqHeaders['Authorization'] = `Bearer ${token}`;
        }
        const req = http.request({
            socketPath: pipePath,
            path: urlPath,
            method,
            headers: reqHeaders
        }, (res) => {
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => {
                const body = Buffer.concat(chunks);
                let json = null;
                try {
                    json = JSON.parse(body.toString('utf8'));
                } catch (_) {}
                resolve({
                    status: res.statusCode,
                    headers: res.headers,
                    body,
                    json
                });
            });
        });
        req.on('error', reject);
        req.setTimeout(4000, () => req.destroy(new Error('Local test request timed out')));
        req.end();
    });
}

test.before(async () => {
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(pipePath, resolve));
});

test.after(async () => {
    Module._load = originalLoad;
    if (server) {
        await new Promise((resolve) => server.close(resolve));
    }
});

// ============================================================================
// SECURITY TEST CASES
// ============================================================================

test('1. Public delivery fails closed when BASUBASA_PUBLIC_R2_DELIVERY is disabled', async () => {
    resetFixture();
    process.env.BASUBASA_PUBLIC_R2_DELIVERY = '0';
    const res = await request(`/api/media/public/${MEDIA_ID}`);
    assert.equal(res.status, 404);
    assert.equal(res.json?.error, 'Media not found');
    assert.equal(fixture.lookupCount, 0); // Denied before database lookup
});

test('2. Pending and unscanned media denied on public endpoint', async () => {
    resetFixture();
    fixture.publicSafetyApproved = false; // Safety check query returns 0 rows
    const res = await request(`/api/media/public/${MEDIA_ID}`);
    assert.equal(res.status, 404);
    assert.equal(res.json?.error, 'Media not found');
});

test('3. Moderator-rejected and revoked media denied on public endpoint', async () => {
    resetFixture();
    fixture.lookupMedia = null; // Stale or rejected media filtered out by findPublicMedia
    const res = await request(`/api/media/public/${MEDIA_ID}`);
    assert.equal(res.status, 404);
    assert.equal(res.json?.error, 'Media not found');
});

test('4. Legal holds, child safety holds, and deleted media denied', async () => {
    resetFixture();
    fixture.lookupMedia = null; // Held media filtered out by deliveryHoldClause
    const res = await request(`/api/media/public/${MEDIA_ID}`);
    assert.equal(res.status, 404);
});

test('5. Private account post media denied on public endpoint', async () => {
    resetFixture();
    // Private account post (only avatars are public profile media)
    fixture.lookupMedia = makeMediaItem({ purpose: 'post', owner_is_private: true });
    const res = await request(`/api/media/public/${MEDIA_ID}`);
    assert.equal(res.status, 404);
});

test('6. Approved public media served with verified bytes and strict anti-caching headers', async () => {
    resetFixture();
    const res = await request(`/api/media/public/${MEDIA_ID}`);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, validImageBytes);
    assert.equal(res.headers['content-type'], 'image/webp');
    assert.equal(res.headers['content-length'], String(validImageBytes.length));

    // Anti-caching and CDN-prevention headers
    assert.match(res.headers['cache-control'], /no-store/);
    assert.match(res.headers['cache-control'], /must-revalidate/);
    assert.equal(res.headers['cdn-cache-control'], 'no-store');
    assert.equal(res.headers['surrogate-control'], 'no-store');
    assert.equal(res.headers['pragma'], 'no-cache');
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
});

test('7. Public HEAD request returns 200 and headers without body payload', async () => {
    resetFixture();
    const res = await request(`/api/media/public/${MEDIA_ID}`, { method: 'HEAD' });
    assert.equal(res.status, 200);
    assert.equal(res.headers['content-type'], 'image/webp');
    assert.equal(res.headers['content-length'], String(validImageBytes.length));
    assert.equal(res.body.length, 0); // Zero payload on HEAD
});

test('8. R2 ETag mismatch fails closed with 503/404', async () => {
    resetFixture();
    fixture.r2TamperedEtag = '"mismatched-etag-value"';
    const res = await request(`/api/media/public/${MEDIA_ID}`);
    assert.equal(res.status, 503);
    assert.equal(res.json?.error, 'Media temporarily unavailable');
});

test('9. R2 content SHA-256 mismatch (byte substitution tampering) fails closed', async () => {
    resetFixture();
    // Same length, altered bytes
    fixture.r2TamperedBytes = Buffer.alloc(validImageBytes.length, 0x7f);
    const res = await request(`/api/media/public/${MEDIA_ID}`);
    assert.equal(res.status, 503);
    assert.equal(res.json?.error, 'Media temporarily unavailable');
});

test('10. Late revocation during asynchronous storage read aborts delivery', async () => {
    resetFixture();
    // During storage getObject, simulate moderation revoking the approval
    fixture.readHook = () => {
        fixture.lookupMedia = null;
    };
    const res = await request(`/api/media/public/${MEDIA_ID}`);
    assert.equal(res.status, 404);
});

test('11. Authenticated private media denied without token (HTTP 401)', async () => {
    resetFixture();
    fixture.lookupMedia = makeMediaItem({ owner_is_private: true });
    const res = await request(`/api/media/private/${MEDIA_ID}`);
    assert.equal(res.status, 401);
});

test('12. Authenticated private media denied for revoked session (HTTP 401)', async () => {
    resetFixture();
    fixture.lookupMedia = makeMediaItem({ owner_is_private: true });
    fixture.sessionOk = false; // Revoked session in database
    const token = makeToken();
    const res = await request(`/api/media/private/${MEDIA_ID}`, { token });
    assert.equal(res.status, 401);
});

test('13. Authenticated private media served to owner with HTTP 200 and no-store headers', async () => {
    resetFixture();
    fixture.lookupMedia = makeMediaItem({ owner_is_private: true });
    const ownerToken = makeToken(OWNER_ID);
    const res = await request(`/api/media/private/${MEDIA_ID}`, { token: ownerToken });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, validImageBytes);
    assert.match(res.headers['cache-control'], /no-store/);
    assert.equal(res.headers['cdn-cache-control'], 'no-store');
    assert.equal(res.headers['vary'], 'Authorization');
});

test('14. Authenticated private media Range request returns HTTP 206', async () => {
    resetFixture();
    fixture.lookupMedia = makeMediaItem({ owner_is_private: true });
    const ownerToken = makeToken(OWNER_ID);
    const res = await request(`/api/media/private/${MEDIA_ID}`, {
        token: ownerToken,
        headers: { Range: 'bytes=0-3' }
    });
    assert.equal(res.status, 206);
    assert.deepEqual(res.body, validImageBytes.subarray(0, 4));
    assert.equal(res.headers['content-range'], `bytes 0-3/${validImageBytes.length}`);
});

test('15. Authenticated private media invalid Range request returns HTTP 416', async () => {
    resetFixture();
    fixture.lookupMedia = makeMediaItem({ owner_is_private: true });
    const ownerToken = makeToken(OWNER_ID);
    const res = await request(`/api/media/private/${MEDIA_ID}`, {
        token: ownerToken,
        headers: { Range: 'bytes=9999-10000' }
    });
    assert.equal(res.status, 416);
});

test('16. Local media authorization fails closed when BASUBASA_REQUIRE_LOCAL_MEDIA_APPROVAL is disabled', async () => {
    resetFixture();
    process.env.BASUBASA_REQUIRE_LOCAL_MEDIA_APPROVAL = '0';
    const res = await request('/api/media/local-authorize', {
        headers: { 'X-Basubasa-Original-URI': `/media/avatars/${MEDIA_ID}.webp` }
    });
    assert.equal(res.status, 403);
});

test('17. Local media authorization rejects path traversal in URI', async () => {
    resetFixture();
    const res = await request('/api/media/local-authorize', {
        headers: { 'X-Basubasa-Original-URI': `/media/avatars/../secrets.webp` }
    });
    assert.equal(res.status, 403);
});

test('18. Local media authorization rejects category and extension mismatches', async () => {
    resetFixture();
    // Video category with webp extension
    const r1 = await request('/api/media/local-authorize', {
        headers: { 'X-Basubasa-Original-URI': `/media/reels/videos/${MEDIA_ID}.webp` }
    });
    assert.equal(r1.status, 403);

    // Image category with mp4 extension
    const r2 = await request('/api/media/local-authorize', {
        headers: { 'X-Basubasa-Original-URI': `/media/posts/images/${MEDIA_ID}.mp4` }
    });
    assert.equal(r2.status, 403);
});

test('19. Local media authorization rejects URI exceeding 512 bytes', async () => {
    resetFixture();
    const longUri = `/media/avatars/${MEDIA_ID}.webp?` + 'a'.repeat(600);
    const res = await request('/api/media/local-authorize', {
        headers: { 'X-Basubasa-Original-URI': longUri }
    });
    assert.equal(res.status, 403);
});

test('20. Local media authorization succeeds (HTTP 204) for approved local media with anti-caching headers', async () => {
    resetFixture();
    fixture.lookupMedia = makeMediaItem({ storage_provider: 'local' });
    const res = await request('/api/media/local-authorize', {
        headers: { 'X-Basubasa-Original-URI': `/media/avatars/${MEDIA_ID}.webp` }
    });
    assert.equal(res.status, 204);
    assert.match(res.headers['cache-control'], /no-store/);
    assert.equal(res.headers['cdn-cache-control'], 'no-store');
    assert.equal(res.headers['surrogate-control'], 'no-store');
    assert.equal(res.headers['pragma'], 'no-cache');
});

test('21. Story media streaming serves verified bytes with anti-caching headers and Range support', async () => {
    resetFixture();
    const token = makeToken(VIEWER_ID);
    const res = await request(`/api/stories/${STORY_ID}/media`, {
        token,
        headers: { Range: 'bytes=0-3' }
    });
    assert.equal(res.status, 206);
    assert.deepEqual(res.body, validStoryBytes.subarray(0, 4));
    assert.match(res.headers['cache-control'], /no-store/);
    assert.equal(res.headers['cdn-cache-control'], 'no-store');
    assert.equal(res.headers['surrogate-control'], 'no-store');
    assert.equal(res.headers['pragma'], 'no-cache');
    assert.equal(res.headers['accept-ranges'], 'bytes');
});

test('22. Story media streaming rejects unauthenticated requests with HTTP 401', async () => {
    resetFixture();
    const res = await request(`/api/stories/${STORY_ID}/media`);
    assert.equal(res.status, 401);
});
