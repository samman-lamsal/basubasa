'use strict';
// Executes the actual backend/routes/posts.js PATCH handler with strict, in-memory
// dependency substitutes. No network, database, R2, filesystem writes or secrets.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const POSTS_FILE = path.join(root, 'backend/routes/posts.js');
const ACTOR = '10000000-0000-4000-8000-000000000001';
const POST = '20000000-0000-4000-8000-000000000002';
const MEDIA = '30000000-0000-4000-8000-000000000003';
const OTHER = '40000000-0000-4000-8000-000000000004';

function setup(existingMedia) {
  const calls = [];
  const handlers = new Map();
  const router = {
    use() {}, get() {}, post() {}, delete() {},
    patch(name, ...args) { handlers.set(name, args.at(-1)); }
  };
  const tx = async (_pool, ids, work, options) => {
    assert.deepEqual(Array.from(ids), [ACTOR]);
    assert.equal(options.user.id, ACTOR);
    calls.push('BEGIN');
    try {
      const answer = await work({ async query(sql, params) {
        if (sql.includes('SELECT p.anonymous_alias_id')) {
          assert.match(sql, /FOR NO KEY UPDATE/);
          assert.deepEqual(Array.from(params), [POST, ACTOR]);
          calls.push('SELECT_POST_FOR_NO_KEY_UPDATE');
          return {rowCount: 1, rows: [{
            anonymous_alias_id: null, account_id: ACTOR,
            content: 'Original', media_id: existingMedia
          }]};
        }
        if (sql.includes('UPDATE posts')) {
          assert.deepEqual(Array.from(params).slice(1), [POST, ACTOR]);
          calls.push('UPDATE_POST');
          return {rowCount: 1, rows: [{id: POST, content: params[0], media_id: existingMedia}]};
        }
        throw Error('Unexpected query in synthetic Post contract: ' + sql.slice(0, 80));
      }});
      calls.push('COMMIT');
      return answer;
    } catch (error) {
      calls.push('ROLLBACK');
      throw error;
    }
  };
  const postIdentity = {identityResponseHeaders() {}, publicAuthor() {return null;}, policy: {}};
  const imports = {
    '../services/safeErrorLog': {logError() {}},
    '../services/publicFailure': {postOptionsMessage() {}, postMediaMessage() {}},
    '../services/createRequestTransaction': {},
    '../services/postIdentity': postIdentity,
    // posts.js imports the pure approved-profile-picture SQL helper (string builder, no I/O).
    '../services/approvedAvatar': require('../backend/services/approvedAvatar'),
    'express': {Router: () => router},
    'crypto': require('node:crypto'),
    '../db': {},
    '../services/accountWriterTransaction': tx,
    '../services/commentV2AccountScopedGate': () => {},
    '../services/mediaPublicUrl': () => {},
    '../services/mediaPlaybackReference': {postMediaFields: () => ({})},
    '../services/anonymousAlias': {getOrCreateAnonymousAlias() {}},
    '../middleware/auth': () => {},
    '../middleware/requireUnrestricted': () => {},
    '../middleware/optionalAuth': () => {},
    '../middleware/privatePostVisibility': {fromParam: () => {}},
    // posts.js:18 imports the pure feed ranking helpers for GET feeds (not exercised by PATCH).
    '../services/feedRanking': require('../backend/services/feedRanking')
  };
  const sandbox = {
    module: {exports: {}},
    process: {env: {PUBLIC_BASE_URL: 'https://example.invalid'}}, Buffer,
    require(name) {
      assert.ok(Object.hasOwn(imports, name), `Unexpected production import: ${name}`);
      return imports[name];
    }
  };
  vm.runInNewContext(fs.readFileSync(POSTS_FILE, 'utf8'), sandbox, {
    filename: POSTS_FILE, timeout: 5000
  });
  const handler = handlers.get('/:postId');
  assert.equal(typeof handler, 'function');
  async function patch(body) {
    const response = {statusCode: 200, body: null,
      status(value) {this.statusCode = value; return this;},
      json(value) {this.body = value; return this;}};
    await handler({params: {postId: POST}, body, user: {id: ACTOR, accountType: 'anonymous'}}, response);
    return response;
  }
  return {patch, calls};
}

const rejected = [
  ['cannot add media to a previously media-free Post', null, {mediaId: MEDIA}],
  ['cannot remove existing media', MEDIA, {mediaId: null}],
  ['cannot replace existing media', MEDIA, {mediaId: OTHER}],
  ['cannot use a non-ID value to change media', MEDIA, {mediaId: {id: MEDIA}}]
];
for (const [label, current, body] of rejected) {
  test(label + ': 409 and rollback without UPDATE', async () => {
    const {patch, calls} = setup(current);
    const result = await patch(body);
    assert.equal(result.statusCode, 409);
    assert.equal(result.body.success, false);
    assert.deepEqual(calls, ['BEGIN', 'SELECT_POST_FOR_NO_KEY_UPDATE', 'ROLLBACK']);
  });
}
for (const [label, current, body] of [
  ['content-only edit with media', MEDIA, {content:'Updated'}],
  ['content-only edit without media', null, {content:'Updated'}],
  ['explicit unchanged media ID', MEDIA, {mediaId: MEDIA,content:'Updated'}],
  ['explicit unchanged empty slot', null, {mediaId: null,content:'Updated'}]
]) {
  test(label + ': 200 and exactly one UPDATE', async () => {
    const {patch, calls} = setup(current);
    const result = await patch(body);
    assert.equal(result.statusCode, 200);
    assert.equal(result.body.success, true);
    assert.equal(result.body.post.content, 'Updated');
    assert.deepEqual(calls, ['BEGIN', 'SELECT_POST_FOR_NO_KEY_UPDATE', 'UPDATE_POST', 'COMMIT']);
  });
}
