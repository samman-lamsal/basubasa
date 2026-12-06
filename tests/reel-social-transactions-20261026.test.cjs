'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const txSource = fs.readFileSync(require.resolve('../backend/services/accountWriterTransaction'), 'utf8');
const txRequire = require('node:module').createRequire(require.resolve('../backend/services/accountWriterTransaction'));
const policy = require('../backend/services/reelReadPolicy');
const source = fs.readFileSync(require.resolve('../backend/routes/reels'), 'utf8').replace(/\r\n/g,'\n');
const actor = '10000000-0000-4000-8000-000000000001';
const reel = '20000000-0000-4000-8000-000000000002';
const session = '30000000-0000-4000-8000-000000000003', other = '40000000-0000-4000-8000-000000000004';

// Execute the actual route callbacks and transaction owner. Only DB/identity
// fixtures are synthetic; this does not assert PostgreSQL privileges or races.
async function run(kind, options = {}) {
    const method = { reaction: 'put', comment: 'post', commentDeletion: 'delete', reelDeletion: 'delete', commentEdit: 'patch' }[kind];
    const path = { reaction: '/:reelId/reaction', comment: '/:reelId/comments', commentDeletion: '/comments/:commentId',
        reelDeletion: '/:reelId', commentEdit: '/comments/:commentId' }[kind];
    const route = source.indexOf(`router.${method}(\n    "${path}",`);
    const start = source.indexOf('async (req, res) => {', route);
    const end = source.indexOf('\n    }\n);', start);
    assert(route > 0 && start > route && end > start);
    const calls = [], releases = [], logged = [];
    const original = Object.assign(new Error('synthetic operation failure'), { code: '42501' });
    const rollbackError = new Error('synthetic rollback failure');
    let connects = 0;
    const pool = {
        async query(sql, params) {
            assert(kind === 'commentEdit' || (kind==='comment'&&options.parent), 'Forbidden out-of-transaction query');
            calls.push({ sql, params });
            if(options.parent){assert.match(sql,/SELECT account_id FROM reel_comments/);return {rowCount:1,rows:[{account_id:other}]};}
            assert.match(sql,/SELECT rc.reel_id, r.account_id/);
            return { rowCount: 1, rows: [{ reel_id:reel,account_id:actor }] };
        },
        async connect() {
            connects++;
            if (options.acquireFail) throw original;
            return {
                async query(sql, params) {
                    calls.push({ sql, params });
                    if (options.fail === sql ||
                        (options.fail === 'write' && /INSERT INTO reel_(reactions|comments)/.test(sql)) ||
                        (options.fail === 'notification' && /(?:INSERT INTO|DELETE FROM) notifications/.test(sql)) ||
                        (options.fail === 'media' && /UPDATE media_assets/.test(sql))) throw original;
                    if (sql === 'ROLLBACK' && options.rollbackFail) throw rollbackError;
                    if (sql.includes('FOR NO KEY UPDATE')) return {rowCount:2,rows:[{id:actor},{id:other}]};
                    if (sql.includes('basubasa_lock_session_for_share')) return {rowCount:1,rows:[{id:session}]};
                    if (/FROM reels\s/.test(sql)) return options.missing ? { rowCount: 0, rows: [] } :
                        { rowCount: 1, rows: [{ id: reel, account_id: options.otherOwner ? other : actor,
                            video_media_id: 'video-id', thumbnail_media_id: 'thumb-id' }] };
                    if (/UPDATE reel_comments/.test(sql) && (options.missing || kind==='commentEdit')) return { rowCount: 0, rows: [] };
                    if(options.parent&&/FROM reel_comments/.test(sql))return {rowCount:1,rows:[{id:reel,account_id:options.parentChanged?actor:other}]};
                    if(options.parent&&/SELECT 1 FROM accounts/.test(sql))return {rowCount:options.parentInactive?0:1,rows:[]};
                    if (/FROM blocks|SELECT reaction/.test(sql)) return { rowCount: 0, rows: [] };
                    return { rowCount: 1, rows: [{ id: '50000000-0000-4000-8000-000000000005', reel_id: reel, reaction: 'like',
                        likes: 1, dislikes: 0, content: 'hello', created_at: '2026-10-26T00:00:00Z' }] };
                },
                release(error) {
                    releases.push(error);
                    if (options.releaseFail) throw Error('synthetic release failure');
                }
            };
        }
    };
    const txModule={exports:{}};
    vm.runInNewContext(txSource,{module:txModule,require:name=>name==='./readCapability'?{signedRead:async()=>({outcome:'ok',account:{account_type:options.normal?'normal':'anonymous',auth_version:2,status:'active',email_verified_at:'synthetic'}})}:txRequire(name)});
    const accountWriterTransaction=txModule.exports;
    const cm={exports:{}};vm.runInNewContext(fs.readFileSync(txRequire.resolve('./createRequestTransaction'),'utf8'),{module:cm,require:n=>n==='./accountWriterTransaction'?accountWriterTransaction:txRequire(n)});
    const createRequest=cm.exports;
    const lockStart=source.indexOf('async function lockReelInteraction('),lockEnd=source.indexOf('\n}\n',lockStart)+2;
    const lockReelInteraction=vm.runInNewContext('('+source.slice(lockStart,lockEnd)+')',{authorizedReelReadSQL:policy.authorizedReelReadSQL});
    const handler = vm.runInNewContext('(' + source.slice(start, end + '\n    }'.length) + ')', {
        pool, accountWriterTransaction, createRequest, lockReelInteraction, isUuid: () => true,
        logError: (...args) => logged.push(args.at(-1)),
        normalizeKlipyGif: () => ({ ok: true, gif: null }),
        publicReelCommentGif: () => null,
        getOrCreateAnonymousAlias: async () => ({ id: 'alias-id', publicAlias: 'anon_12345678' }),
        postIdentity: {
            IDENTITY_SCHEMA_READY: false,
            freshActorMode: type => type,
            identityInsert: () => ({ column: '', value: '' })
        }
    });
    const res = {
        code: 200,
        set(name, value) { assert.equal(name, 'Cache-Control'); assert.equal(value, 'no-store'); return this; },
        status(code) { this.code = code; return this; },
        json(body) {
            if (body.success) {
                assert.equal(calls.at(-1).sql, 'COMMIT');
                assert.equal(releases.length, 1, 'response follows transaction completion and release');
                if (options.responseFail) throw original;
            }
            this.body = body;
            return this;
        }
    };
    await handler({ get:()=>Date.now().toString(16).padStart(12,'0').replace(/(.{8})(.{4})/,'$1-$2')+'-7000-8000-000000000001', params: { reelId: reel, commentId: 'comment-id' }, user: { id: actor, sessionId:session, authVersion:2, accountType: options.normal ? 'normal' : 'anonymous' }, reelMutationOwner:options.otherOwner?other:actor,
        body: { reaction: 'like', content: 'hello', ...(options.parent?{parentCommentId:reel}:{}) } }, res);
    return { calls, releases, logged, original, rollbackError, connects, res };
}

for (const kind of ['reaction', 'comment']) {
    test(`${kind}: actual handler commits once before success and releases once`, async () => {
        const r = await run(kind);
        assert.equal(r.res.code, kind === 'reaction' ? 200 : 201);
        assert.equal(r.res.body.success, true);
        assert.equal(r.calls.filter(x => x.sql === 'COMMIT').length, 1);
        assert.equal(r.calls.filter(x => x.sql === 'ROLLBACK').length, 0);
        assert.deepEqual(r.releases, [undefined]);
    });
    test(`${kind}: failed BEGIN discards without rollback or writes`, async () => {
        const r = await run(kind, { fail: 'BEGIN' });
        assert.equal(r.res.code, 500);
        assert.deepEqual(r.calls.map(x => x.sql), ['BEGIN']);
        assert.deepEqual(r.releases, [r.original]);
        assert.deepEqual(r.logged, [r.original]);
    });
    test(`${kind}: failed write and failed rollback preserve the original SQL error`, async () => {
        const r = await run(kind, { fail: 'write', rollbackFail: true, releaseFail: true });
        assert.equal(r.res.code, 500);
        assert.equal(r.calls.filter(x => x.sql === 'ROLLBACK').length, 1);
        assert(!r.calls.some(x => x.sql === 'COMMIT'));
        assert.deepEqual(r.releases, [r.rollbackError]);
        assert.deepEqual(r.logged, [r.original]);
    });
    test(`${kind}: uncertain COMMIT discards without rollback or automatic replay`, async () => {
        const r = await run(kind, { fail: 'COMMIT' });
        assert.equal(r.res.code, 500);
        assert.equal(r.connects, 1);
        assert.equal(r.calls.filter(x => x.sql === 'COMMIT').length, 1);
        assert(!r.calls.some(x => x.sql === 'ROLLBACK'));
        assert.deepEqual(r.releases, [r.original]);
    });
    test(`${kind}: missing Reel rolls back once even when rollback fails`, async () => {
        const r = await run(kind, { missing: true, rollbackFail: true });
        assert.equal(r.res.code, 404);
        assert.equal(r.calls.filter(x => x.sql === 'ROLLBACK').length, 1);
        assert(!r.calls.some(x => /INSERT INTO (reel_comments|notifications)|COMMIT/.test(x.sql))); // pending receipt is rolled back
        assert.deepEqual(r.releases, [r.rollbackError]);
    });
    test(`${kind}: acquisition failure is handled without release of an unacquired client`, async () => {
        const r = await run(kind, { acquireFail: true });
        assert.equal(r.res.code, 500);
        assert.deepEqual(r.calls, []);
        assert.deepEqual(r.releases, []);
        assert.deepEqual(r.logged, [r.original]);
    });
}

test('normal Reel comment remains blocked by the existing disabled identity gate', async () => {
    const r = await run('comment', { normal: true });
    assert.equal(r.res.code, 503);
    assert.match(r.res.body.error, /identity schema/);
    // Durable receipt claims (20261027) precede route work and are rolled back with it.
    assert(!r.calls.some(x => /INSERT INTO (reel_comments|notifications)|COMMIT/.test(x.sql)));
    assert.equal(r.calls.at(-1).sql, 'ROLLBACK');
    assert.deepEqual(r.releases, [undefined]);
});
test('response failure after successful COMMIT cannot roll back committed work', async () => {
    const r = await run('reaction', { responseFail: true });
    assert.equal(r.res.code, 500);
    assert.equal(r.calls.at(-1).sql, 'COMMIT');
    assert(!r.calls.some(x => x.sql === 'ROLLBACK'));
    assert.deepEqual(r.releases, [undefined]);
});
test('comment notification failure rolls back comment insertion on the same client', async () => {
    const r = await run('comment', { otherOwner: true, fail: 'notification' });
    assert.equal(r.res.code, 500);
    assert(r.calls.some(x => /INSERT INTO reel_comments/.test(x.sql)));
    assert(r.calls.some(x => /INSERT INTO notifications/.test(x.sql)));
    assert.equal(r.calls.at(-1).sql, 'ROLLBACK');
    assert(!r.calls.some(x => x.sql === 'COMMIT'));
    assert.deepEqual(r.releases, [undefined]);
});

for (const kind of ['commentDeletion', 'reelDeletion']) {
    test(`${kind}: logical deletion and related records commit together; no storage call`, async () => {
        const r = await run(kind);
        assert.equal(r.res.code, 200);
        assert.equal(r.res.body.deleted, true);
        assert.equal(r.calls[0].sql, 'BEGIN');
        assert.equal(r.calls.at(-1).sql, 'COMMIT');
        assert.equal(r.calls.filter(x => x.sql === 'COMMIT').length, 1);
        assert.deepEqual(r.releases, [undefined]);
        if (kind === 'commentDeletion') {
            const mutation=r.calls.find(x=>x.sql.includes('UPDATE reel_comments'));
            assert.match(mutation.sql, /account_id = \$2/);
            assert.deepEqual(Array.from(mutation.params), ['comment-id', actor]);
            assert(r.calls.some(x=>x.sql.includes('DELETE FROM notifications')));
        } else {
            const ownership=r.calls.find(x=>x.sql.includes('FROM reels'));assert.match(ownership.sql, /account_id = \$2/);
            assert(r.calls.some(x=>x.sql.includes('UPDATE reels')));
            assert(r.calls.some(x=>x.sql.includes('UPDATE media_assets')));
        }
    });
    test(`${kind}: dependent write failure rolls back, including dirty connection disposal`, async () => {
        const r = await run(kind, { fail: kind === 'commentDeletion' ? 'notification' : 'media', rollbackFail: true });
        assert.equal(r.res.code, kind === 'commentDeletion' ? 500 : 503);
        assert.equal(r.calls.filter(x => x.sql === 'ROLLBACK').length, 1);
        assert(!r.calls.some(x => x.sql === 'COMMIT'));
        assert.deepEqual(r.releases, [r.rollbackError]);
    });
    test(`${kind}: failed BEGIN and uncertain COMMIT cannot recycle or replay the connection`, async () => {
        for (const fail of ['BEGIN', 'COMMIT']) {
            const r = await run(kind, { fail });
            assert.equal(r.res.code, kind === 'commentDeletion' ? 500 : 503);
            assert(!r.calls.some(x => x.sql === 'ROLLBACK'));
            assert.equal(r.connects, 1);
            assert.equal(r.calls.filter(x => x.sql === fail).length, 1);
            assert.deepEqual(r.releases, [r.original]);
        }
    });
    test(`${kind}: ownership/missing-row rejection cannot commit writes`, async () => {
        const r = await run(kind, { missing: true });
        assert.equal(r.res.code, 404);
        assert.equal(r.calls.at(-1).sql, 'ROLLBACK');
        assert(!r.calls.some(x => x.sql === 'COMMIT'));
        assert.deepEqual(r.releases, [undefined]);
    });
}
test('commentEdit: deletion winning the guarded update returns 404 without crashing', async () => {
    const r = await run('commentEdit');
    assert.equal(r.res.code, 404);
    const update=r.calls.find(q=>/UPDATE reel_comments/.test(q.sql));
    assert.match(update.sql, /account_id = \$3/);
    assert.match(update.sql, /deleted_at IS NULL/);
    assert.equal(r.connects, 1);assert.equal(r.calls.at(-1).sql,'ROLLBACK');
    assert.deepEqual(r.releases,[undefined]);
    assert.deepEqual(r.logged, []);
});

test('Reel replies include the parent author in the original sorted account lock set',async()=>{
    const r=await run('comment',{parent:true});assert.equal(r.res.code,201);
    const locks=r.calls.find(q=>q.sql.includes('FOR NO KEY UPDATE'));
    assert.deepEqual(Array.from(locks.params[0]),[actor,other]);
    assert.match(r.calls.find(q=>q.sql.includes('FROM reel_comments')&&!q.sql.includes('SELECT account_id')).sql,/FOR SHARE/);
});

test('Reel reply parent ownership or lifecycle change denies writes under the fixed lock set',async()=>{
    for(const option of [{parentChanged:true},{parentInactive:true}]){
        const r=await run('comment',{parent:true,...option});assert.equal(r.res.code,400);
        assert(!r.calls.some(q=>/INSERT INTO (reel_comments|notifications)|COMMIT/.test(q.sql)));assert.equal(r.calls.at(-1).sql,'ROLLBACK');
    }
});
