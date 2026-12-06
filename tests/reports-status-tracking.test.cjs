'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const actor = '11111111-1111-4111-8111-111111111111';
const otherActor = '99999999-9999-4999-8999-999999999999';
const reportId1 = '22222222-2222-4222-8222-222222222222';
const reportId2 = '33333333-3333-4333-8333-333333333333';
const postId = '44444444-4444-4444-8444-444444444444';

function loadReportsRoute(mockPool) {
    const routes = { get: {}, post: {}, use: [] };
    const router = {
        use(fn) { routes.use.push(fn); },
        post(p, ...chain) { routes.post[p] = chain.at(-1); },
        get(p, ...chain) { routes.get[p] = chain.at(-1); }
    };
    const module = { exports: {} };
    const source = fs.readFileSync(path.resolve(__dirname, '../backend/routes/reports.js'), 'utf8');
    vm.runInNewContext(source, {
        module,
        console: { error() {} },
        Buffer,
        require(name) {
            if (name === 'express') return { Router: () => router };
            if (name === '../db') return mockPool;
            if (name === '../services/safeErrorLog') return { logError() {} };
            if (name === '../middleware/auth') return (req, res, next) => next();
            if (name === '../services/reportCreationTransaction') return { submitReportAtomic: async () => ({ kind: 'created', report: {} }) };
            throw Error('Unexpected require: ' + name);
        }
    });
    return routes;
}

function makeRes() {
    const headers = {};
    const res = {
        statusCode: 200,
        body: null,
        set(h) { Object.assign(headers, h); return this; },
        status(code) { this.statusCode = code; return this; },
        json(data) { this.body = data; return this; }
    };
    return { res, headers };
}

test('security headers are registered in middleware', () => {
    const routes = loadReportsRoute({});
    assert(routes.use.length >= 1);
    const { res, headers } = makeRes();
    let nextCalled = false;
    routes.use[0]({}, res, () => { nextCalled = true; });
    assert.equal(nextCalled, true);
    assert.equal(headers['Cache-Control'], 'private, no-store');
    assert.equal(headers['Vary'], 'Authorization');
    assert.equal(headers['X-Content-Type-Options'], 'nosniff');
});

test('GET /mine lists authenticated user submitted reports with clean projection', async () => {
    const calls = [];
    const mockPool = {
        async query(sql, params) {
            calls.push({ sql, params });
            return {
                rows: [
                    {
                        id: reportId1,
                        post_id: postId,
                        comment_id: null,
                        reel_id: null,
                        reel_comment_id: null,
                        reason: 'spam',
                        details: 'Spam report details',
                        status: 'pending',
                        action_taken: 'none',
                        created_at: '2026-10-31T09:00:00Z',
                        closed_at: null,
                        reviewed_by_account_id: 'secret-mod',
                        resolution_note: 'internal moderator secret'
                    }
                ]
            };
        }
    };
    const routes = loadReportsRoute(mockPool);
    const { res } = makeRes();
    await routes.get['/mine']({ user: { id: actor }, query: {} }, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.reports.length, 1);
    const r = res.body.reports[0];
    assert.equal(r.id, reportId1);
    assert.equal(r.postId, postId);
    assert.equal(r.reason, 'spam');
    assert.equal(r.status, 'pending');
    assert.equal(r.actionTaken, 'none');
    // Ensure moderator secrets are NEVER projected
    assert.equal(r.reviewed_by_account_id, undefined);
    assert.equal(r.reviewedByAccountId, undefined);
    assert.equal(r.resolution_note, undefined);
    assert.equal(r.resolutionNote, undefined);
    assert.equal(r.reporter_account_id, undefined);
    assert.equal(r.reporterAccountId, undefined);
    // Ensure query filtered by reporter_account_id
    assert.match(calls[0].sql, /reporter_account_id = \$1/);
    assert.equal(calls[0].params[0], actor);
});

test('GET /mine filters by allowed status', async () => {
    const calls = [];
    const mockPool = {
        async query(sql, params) {
            calls.push({ sql, params });
            return { rows: [] };
        }
    };
    const routes = loadReportsRoute(mockPool);
    const { res } = makeRes();
    await routes.get['/mine']({ user: { id: actor }, query: { status: 'resolved' } }, res);

    assert.equal(res.statusCode, 200);
    assert.match(calls[0].sql, /status = \$2/);
    assert.equal(calls[0].params[1], 'resolved');
});

test('GET /mine rejects invalid status with 400', async () => {
    const mockPool = { async query() { throw Error('Should not query'); } };
    const routes = loadReportsRoute(mockPool);
    const { res } = makeRes();
    await routes.get['/mine']({ user: { id: actor }, query: { status: 'unknown_status' } }, res);

    assert.equal(res.statusCode, 400);
    assert.equal(res.body.error, 'Invalid report status');
});

test('GET /:id rejects malformed UUID with 400', async () => {
    const mockPool = { async query() { throw Error('Should not query'); } };
    const routes = loadReportsRoute(mockPool);
    const { res } = makeRes();
    await routes.get['/:id']({ user: { id: actor }, params: { id: 'not-a-uuid' } }, res);

    assert.equal(res.statusCode, 400);
    assert.equal(res.body.error, 'Invalid reportId');
});

test('GET /:id returns report if owned by authenticated user', async () => {
    const calls = [];
    const mockPool = {
        async query(sql, params) {
            calls.push({ sql, params });
            return {
                rowCount: 1,
                rows: [
                    {
                        id: reportId1,
                        post_id: postId,
                        comment_id: null,
                        reel_id: null,
                        reel_comment_id: null,
                        reason: 'harassment',
                        details: 'Details',
                        status: 'resolved',
                        action_taken: 'post_removed',
                        created_at: '2026-10-31T09:00:00Z',
                        closed_at: '2026-10-31T09:30:00Z',
                        reviewed_by_account_id: 'secret-mod',
                        resolution_note: 'internal moderator secret'
                    }
                ]
            };
        }
    };
    const routes = loadReportsRoute(mockPool);
    const { res } = makeRes();
    await routes.get['/:id']({ user: { id: actor }, params: { id: reportId1 } }, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    assert.equal(res.body.report.id, reportId1);
    assert.equal(res.body.report.status, 'resolved');
    assert.equal(res.body.report.actionTaken, 'post_removed');
    assert.equal(res.body.report.reviewed_by_account_id, undefined);
    assert.equal(res.body.report.resolution_note, undefined);
    assert.equal(calls[0].params[0], reportId1);
    assert.equal(calls[0].params[1], actor);
});

test('GET /:id returns 404 when report belongs to another user (BOLA defense)', async () => {
    const mockPool = {
        async query(sql, params) {
            // Emulate PostgreSQL WHERE id = $1 AND reporter_account_id = $2 returning 0 rows
            return { rowCount: 0, rows: [] };
        }
    };
    const routes = loadReportsRoute(mockPool);
    const { res } = makeRes();
    await routes.get['/:id']({ user: { id: otherActor }, params: { id: reportId1 } }, res);

    assert.equal(res.statusCode, 404);
    assert.equal(res.body.error, 'Report not found');
});


test('GET /mine provides stable next-page cursor scoped to same reporter', async () => {
    const calls = [];
    const rows = [
        { id: reportId1, created_at: '2026-10-31T09:00:00.123Z', cursor_created_at: '2026-10-31T09:00:00.123456Z', status: 'resolved' },
        { id: reportId2, created_at: '2026-10-31T08:00:00.123Z', cursor_created_at: '2026-10-31T08:00:00.123456Z', status: 'resolved' },
        { id: '77777777-7777-4777-8777-777777777777', created_at: '2026-10-31T07:00:00.123Z', cursor_created_at: '2026-10-31T07:00:00.123456Z', status: 'resolved' }
    ];
    const mockPool = { async query(sql, params) {
        calls.push({ sql, params });
        return { rows: calls.length === 1 ? rows : [rows[2]] };
    } };
    const routes = loadReportsRoute(mockPool);
    let { res } = makeRes();
    await routes.get['/mine']({ user: { id: actor }, query: { status: 'resolved', limit: '2' } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.reports.length, 2);
    assert.equal(res.body.hasMore, true);
    assert.equal(typeof res.body.nextCursor, 'string');
    assert.match(calls[0].sql, /LIMIT \$3/);
    assert.equal(calls[0].params[2], 3);
    const c = JSON.parse(Buffer.from(res.body.nextCursor, 'base64url'));
    assert.equal(c.id, reportId2);
    assert.equal(c.t, '2026-10-31T08:00:00.123456Z');

    const token = res.body.nextCursor;
    ({ res } = makeRes());
    await routes.get['/mine']({ user: { id: actor }, query: { status: 'resolved', limit: '2', cursor: token } }, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.reports.length, 1);
    assert.equal(res.body.hasMore, false);
    assert.equal(res.body.nextCursor, null);
    assert.match(calls[1].sql, /\(created_at, id\) < \(\$3::timestamptz, \$4::uuid\)/);
    assert.deepEqual(Array.from(calls[1].params), [actor, 'resolved', c.t, c.id, 3]);
});

test('GET /mine rejects oversized and malformed cursors without querying', async () => {
    const routes = loadReportsRoute({ async query() { throw Error('Must not query'); } });
    for (const token of ['garbage', 'a'.repeat(513), [],
                         Buffer.from(JSON.stringify({ t: 'invalid', id: reportId1 })).toString('base64url')]) {
        const { res } = makeRes();
        await routes.get['/mine']({ user: { id: actor }, query: { cursor: token } }, res);
        assert.equal(res.statusCode, 400);
        assert.equal(res.body.error, 'Invalid cursor');
    }
});
