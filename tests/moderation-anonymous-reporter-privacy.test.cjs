'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const modId = '11111111-1111-4111-8111-111111111111';
const normalReporter = '22222222-2222-4222-8222-222222222222';
const anonReporter = '33333333-3333-4333-8333-333333333333';
const report1 = '44444444-4444-4444-8444-444444444444';
const report2 = '55555555-5555-4555-8555-555555555555';
const postId = '66666666-6666-4666-8666-666666666666';

function loadModerationGetReports(mockPool) {
    let getReportsHandler;
    const router = {
        get(routePath, ...chain) {
            if (routePath === '/reports') getReportsHandler = chain.at(-1);
        },
        post() {}
    };
    const deps = {
        '../services/safeErrorLog': { logError() {} },
        express: { Router: () => router },
        '../db': mockPool,
        '../services/reportWriterCoordination': { reportWriterCoordination: async () => {} },
        '../services/moderationActorTransactionGuard': {
            assertModerationActorInTransaction: async () => {},
            sendModerationAuthFailure: () => false
        },
        '../services/commentV2AccountScopedGate': async () => {},
        '../middleware/auth': (_req, _res, next) => next(),
        '../middleware/requireModerator': (_req, _res, next) => next(),
        '../middleware/requireAdmin': (_req, _res, next) => next()
    };
    const m = { exports: {} };
    const source = fs.readFileSync(path.resolve(__dirname, '../backend/routes/moderation.js'), 'utf8');
    vm.runInNewContext(source, {
        module: m,
        exports: m.exports,
        require: name => deps[name],
        console: { error() {} },
        Buffer
    });
    return getReportsHandler;
}

test('GET /api/moderation/reports masks reporterAccountId for anonymous accounts', async () => {
    const mockPool = {
        async query(sql, values) {
            return {
                rows: [
                    {
                        id: report1,
                        reporter_account_id: normalReporter,
                        reporter_account_type: 'normal',
                        post_id: postId,
                        comment_id: null,
                        reel_id: null,
                        reel_comment_id: null,
                        reason: 'spam',
                        details: null,
                        status: 'pending',
                        created_at: new Date().toISOString(),
                        reviewed_by_account_id: null,
                        reviewed_at: null,
                        resolution_note: null,
                        action_taken: 'none',
                        closed_at: null,
                        cursor_created_at: new Date().toISOString(),
                        reviewer_role: null,
                        reviewer_username: null,
                        post_content: 'Test content',
                        post_media_url: null,
                        post_author_account_id: '77777777-7777-4777-8777-777777777777',
                        post_deleted_at: null,
                        post_anonymous_alias: null,
                        post_author_username: 'author_one',
                        post_author_status: 'active',
                        post_author_role: 'user'
                    },
                    {
                        id: report2,
                        reporter_account_id: anonReporter,
                        reporter_account_type: 'anonymous',
                        post_id: postId,
                        comment_id: null,
                        reel_id: null,
                        reel_comment_id: null,
                        reason: 'harassment',
                        details: 'Anon report details',
                        status: 'pending',
                        created_at: new Date().toISOString(),
                        reviewed_by_account_id: null,
                        reviewed_at: null,
                        resolution_note: null,
                        action_taken: 'none',
                        closed_at: null,
                        cursor_created_at: new Date().toISOString(),
                        reviewer_role: null,
                        reviewer_username: null,
                        post_content: 'Test content',
                        post_media_url: null,
                        post_author_account_id: '77777777-7777-4777-8777-777777777777',
                        post_deleted_at: null,
                        post_anonymous_alias: null,
                        post_author_username: 'author_one',
                        post_author_status: 'active',
                        post_author_role: 'user'
                    }
                ]
            };
        }
    };

    const handler = loadModerationGetReports(mockPool);
    const req = {
        query: { status: 'pending' },
        user: { id: modId, sessionId: 'sess-1', authVersion: 1 },
        moderator: { accountId: modId, role: 'moderator' }
    };
    let responseCode = 200;
    let responseBody = null;
    const res = {
        status(c) { responseCode = c; return this; },
        json(b) { responseBody = b; return this; }
    };

    await handler(req, res);
    assert.equal(responseCode, 200);
    assert.equal(responseBody.success, true);
    assert.equal(responseBody.reports.length, 2);

    const normalReport = responseBody.reports.find(r => r.id === report1);
    assert.equal(normalReport.reporterAccountId, normalReporter);

    const anonReport = responseBody.reports.find(r => r.id === report2);
    // Anonymous reporter identity must be masked as null
    assert.equal(anonReport.reporterAccountId, null);
});


test('missing/unexpected reporter account type does not expose the internal UUID', async () => {
    for (const accountType of [null, undefined, 'unrecognized']) {
        const handler = loadModerationGetReports({
            async query() {
                return { rows: [{
                    id: report2,
                    reporter_account_id: anonReporter,
                    reporter_account_type: accountType,
                    status: 'pending',
                    created_at: new Date().toISOString(),
                    cursor_created_at: new Date().toISOString(),
                    reason: 'spam',
                    post_id: postId
                }] };
            }
        });
        let body;
        await handler({ query: { status: 'pending' },
            user: { id: modId, sessionId: 'sess-1', authVersion: 1 },
            moderator: { accountId: modId, role: 'moderator' } },
            { status() { return this; }, json(value) { body = value; return this; } });
        assert.equal(body?.success, true);
        assert.equal(body.reports[0].reporterAccountId, null);
    }
});
