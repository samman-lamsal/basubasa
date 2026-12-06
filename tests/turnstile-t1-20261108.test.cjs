'use strict';
// T-1 (REVIEW ONLY): Turnstile verification unit tests. No network: fetch is injected.
const test = require('node:test');
const assert = require('node:assert/strict');
const {config, verifyToken, requireTurnstile, VERIFY_URL} = require('../backend/services/turnstile');

const TOKEN = 'X'.repeat(40);
const reply = (body, ok = true) => async (url, opts) => { reply.last = {url, opts}; return {ok, json: async () => body}; };
function run(mw, {body = {}, headers = {}, user} = {}) {
  return new Promise(resolve => {
    const req = {body, ip: '203.0.113.7', user, get: h => headers[h.toLowerCase()]};
    const res = {status(c) { this.code = c; return this; }, json(j) { resolve({code: this.code, body: j}); }};
    Promise.resolve(mw(req, res, () => resolve({code: 'next'})));
  });
}
const ENV = {BASUBASA_TURNSTILE_REQUIRED: '1', BASUBASA_TURNSTILE_SECRET: 'secret-test'};

test('required without a secret refuses at startup (fail closed)', () => {
  assert.throws(() => config({BASUBASA_TURNSTILE_REQUIRED: '1'}), /SECRET required/);
});
test('not required (development) passes through without calling Cloudflare', async () => {
  let called = false;
  const mw = requireTurnstile('register', {env: {}, fetchImpl: async () => { called = true; }});
  assert.equal((await run(mw)).code, 'next'); assert.equal(called, false);
});
test('valid token with matching action passes; secret, token and IP are sent to siteverify', async () => {
  const f = reply({success: true, action: 'register', hostname: 'basubasa.com'});
  const mw = requireTurnstile('register', {env: ENV, fetchImpl: f});
  assert.equal((await run(mw, {body: {turnstileToken: TOKEN}})).code, 'next');
  assert.equal(reply.last.url, VERIFY_URL);
  const sent = new URLSearchParams(reply.last.opts.body.toString());
  assert.equal(sent.get('secret'), 'secret-test'); assert.equal(sent.get('response'), TOKEN); assert.equal(sent.get('remoteip'), '203.0.113.7');
});
test('missing token -> 403 without calling Cloudflare', async () => {
  let called = false;
  const mw = requireTurnstile('register', {env: ENV, fetchImpl: async () => { called = true; }});
  const r = await run(mw); assert.equal(r.code, 403); assert.equal(r.body.code, 'TURNSTILE_FAILED'); assert.equal(called, false);
});
test('rejected token -> 403', async () => {
  const r = await run(requireTurnstile('register', {env: ENV, fetchImpl: reply({success: false, 'error-codes': ['invalid-input-response']})}), {body: {turnstileToken: TOKEN}});
  assert.equal(r.code, 403);
});
test('token minted for another action is refused (notice token cannot sign up)', async () => {
  const r = await run(requireTurnstile('register', {env: ENV, fetchImpl: reply({success: true, action: 'notice'})}), {body: {turnstileToken: TOKEN}});
  assert.equal(r.code, 403);
});
test('hostname allow-list enforced when configured', async () => {
  const env = {...ENV, BASUBASA_TURNSTILE_HOSTNAMES: 'basubasa.com'};
  const bad = await run(requireTurnstile('register', {env, fetchImpl: reply({success: true, action: 'register', hostname: 'evil.example'})}), {body: {turnstileToken: TOKEN}});
  const good = await run(requireTurnstile('register', {env, fetchImpl: reply({success: true, action: 'register', hostname: 'BASUBASA.com'})}), {body: {turnstileToken: TOKEN}});
  assert.equal(bad.code, 403); assert.equal(good.code, 'next');
});
test('Cloudflare unreachable or HTTP error -> 503, never a silent pass', async () => {
  const down = await run(requireTurnstile('register', {env: ENV, fetchImpl: async () => { throw new Error('ECONNRESET'); }}), {body: {turnstileToken: TOKEN}});
  const http500 = await run(requireTurnstile('register', {env: ENV, fetchImpl: reply({}, false)}), {body: {turnstileToken: TOKEN}});
  assert.equal(down.code, 503); assert.equal(down.body.code, 'TURNSTILE_UNAVAILABLE'); assert.equal(http500.code, 503);
});
test('token also accepted from the cf-turnstile-response header', async () => {
  const r = await run(requireTurnstile('notice', {env: ENV, fetchImpl: reply({success: true, action: 'notice'})}), {headers: {'cf-turnstile-response': TOKEN}});
  assert.equal(r.code, 'next');
});
test('`when` skips the check for signed-in notifiers only', async () => {
  const mw = requireTurnstile('notice', {env: ENV, when: req => !(req.user && req.user.id), fetchImpl: reply({success: false})});
  assert.equal((await run(mw, {user: {id: 'u1'}})).code, 'next');
  assert.equal((await run(mw, {body: {turnstileToken: TOKEN}})).code, 403);
});
test('oversized token refused without network', async () => {
  let called = false;
  const r = await run(requireTurnstile('register', {env: ENV, fetchImpl: async () => { called = true; }}), {body: {turnstileToken: 'x'.repeat(5000)}});
  assert.equal(r.code, 403); assert.equal(called, false);
});
test('verifyToken: success without action field is accepted (Cloudflare test keys omit it)', async () => {
  assert.deepEqual(await verifyToken(TOKEN, {secret: 's', expectedAction: 'register', fetchImpl: reply({success: true})}), {ok: true});
});
