'use strict';
// D29 regression: layered rate limits through the real createApp + real express-rate-limit over real HTTP.
// Small limits via the validated env knobs; clients are simulated with X-Forwarded-For (app trusts exactly one proxy).
const assert = require('node:assert/strict'), http = require('node:http'), crypto = require('node:crypto');
const path = require('node:path');
// D29 is REVIEW ONLY: the wiring lives in review_proposals/20261114_D29_rate_limit_wiring_REVIEW_ONLY.patch, applied in the
// lab overlay copy. Point BASUBASA_REVIEW_BACKEND at that copy to run; otherwise every test is skipped (source unwired).
const B = process.env.BASUBASA_REVIEW_BACKEND || path.join(__dirname, '..', 'backend');
const WIRED = require('node:fs').readFileSync(path.join(B, 'app.js'), 'utf8').includes('rateLimitPolicy');
const test = (name, fn) => require('node:test')(name, { skip: WIRED ? false : 'D29 wiring not applied (review-only patch)' }, fn);
const express = require(path.join(B, 'node_modules/express'));
const jwt = require(path.join(B, 'node_modules/jsonwebtoken'));
const SECRET = crypto.randomBytes(32).toString('hex');
const pool = { query: async () => { throw Error('DB_NOT_EXPECTED'); } };
const ENV = { BASUBASA_RATE_IP_CEILING: '300', BASUBASA_RATE_ANON_PER_IP: '60', BASUBASA_RATE_ACCOUNT: '100',
  BASUBASA_RATE_WRITES_PER_ACCOUNT: '20', BASUBASA_RATE_LOGIN_FAILS_PER_IP: '10', BASUBASA_RATE_LOGIN_FAILS_PER_ID: '3' };

function makeApp(extra = {}) {
  const saved = {}; for (const [k, v] of Object.entries({ ...ENV, ...extra, JWT_ACCESS_SECRET: SECRET })) { saved[k] = process.env[k]; process.env[k] = v; }
  const ok = () => { const r = express.Router(); r.all(/.*/, (req, res) => res.json({ success: true })); return r; };
  const auth = () => { const r = express.Router(); r.post('/login', (req, res) => res.status(401).json({ success: false })); r.all(/.*/, (req, res) => res.json({ success: true })); return r; };
  const loadRoute = n => n === 'storyReports' ? { publicRouter: ok(), moderatorRouter: ok() } : n === 'auth' ? auth() : ok();
  delete require.cache[require.resolve(path.join(B, 'app'))];
  const app = require(path.join(B, 'app')).createApp({ pool, environment: 'development', loadRoute });
  return { app, restore() { for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v); } };
}
async function serve(app, fn) {
  const s = app.listen(0, '127.0.0.1'); await new Promise(r => s.once('listening', r));
  try { return await fn(s.address().port); } finally { s.close(); }
}
const call = (port, method, p, { ip = '198.51.100.7', token, body } = {}) => new Promise((resolve, reject) => {
  const data = body ? JSON.stringify(body) : null;
  const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: { 'X-Forwarded-For': ip,
    ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) } },
    res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
  req.on('error', reject); if (data) req.write(data); req.end();
});
const tokenFor = (sub, secret = SECRET) => jwt.sign({ sub, authVersion: 0, sessionId: crypto.randomUUID() }, secret, { algorithm: 'HS256', expiresIn: '15m' });
async function burst(port, n, method, p, opts) { const out = []; for (let i = 0; i < n; i++) out.push(await call(port, method, p, opts)); return out; }

test('shared IP: each signed-in account gets its own budget (CGNAT positive)', async () => {
  const { app, restore } = makeApp();
  try { await serve(app, async port => {
    const a = tokenFor(crypto.randomUUID()), b = tokenFor(crypto.randomUUID());
    const ra = await burst(port, 100, 'GET', '/api/posts', { token: a });
    const rb = await burst(port, 100, 'GET', '/api/posts', { token: b });
    assert.ok(ra.every(s => s === 200) && rb.every(s => s === 200), 'both neighbours fully served');
    assert.equal(await call(port, 'GET', '/api/posts', { token: a }), 429, 'account A capped at its own limit');
  }); } finally { restore(); }
});

test('unauthenticated scraping stays per-IP limited (negative)', async () => {
  const { app, restore } = makeApp();
  try { await serve(app, async port => {
    const r = await burst(port, 61, 'GET', '/api/posts', { ip: '203.0.113.9' });
    assert.ok(r.slice(0, 60).every(s => s === 200)); assert.equal(r[60], 429);
    assert.equal(await call(port, 'GET', '/api/posts', { ip: '203.0.113.10' }), 200, 'other IPs unaffected');
  }); } finally { restore(); }
});

test('forged or wrong-secret token gains nothing: treated as anonymous per-IP (negative)', async () => {
  const { app, restore } = makeApp();
  try { await serve(app, async port => {
    const r = [];
    for (let i = 0; i < 61; i++) r.push(await call(port, 'GET', '/api/posts', { ip: '203.0.113.20', token: tokenFor(crypto.randomUUID(), 'not-the-secret') }));
    assert.equal(r[60], 429);
  }); } finally { restore(); }
});

test('per-IP flood ceiling holds across many accounts (token rotation negative)', async () => {
  const { app, restore } = makeApp();
  try { await serve(app, async port => {
    let first429 = -1;
    for (let i = 0; i < 305 && first429 < 0; i++) if (await call(port, 'GET', '/api/posts', { ip: '203.0.113.30', token: tokenFor(crypto.randomUUID()) }) === 429) first429 = i;
    assert.equal(first429, 300, 'ceiling = 300 requests per IP regardless of account');
  }); } finally { restore(); }
});

test('content writes have a separate per-account budget; reads unaffected', async () => {
  const { app, restore } = makeApp();
  try { await serve(app, async port => {
    const t = tokenFor(crypto.randomUUID());
    const w = await burst(port, 21, 'POST', '/api/comments', { token: t, body: {} });
    assert.ok(w.slice(0, 20).every(s => s === 200)); assert.equal(w[20], 429);
    assert.equal(await call(port, 'GET', '/api/posts', { token: t }), 200, 'reading still allowed');
  }); } finally { restore(); }
});

test('login: per-identifier limit stops cross-IP guessing; per-IP limit stops spraying', async () => {
  const { app, restore } = makeApp();
  try { await serve(app, async port => {
    const r = [];
    for (let i = 0; i < 4; i++) r.push(await call(port, 'POST', '/api/auth/login', { ip: `192.0.2.${i + 1}`, body: { email: 'Victim@Example.test', password: 'x' } }));
    assert.deepEqual(r, [401, 401, 401, 429], 'victim email locked after 3 failures from 3 IPs');
    assert.equal(await call(port, 'POST', '/api/auth/login', { ip: '192.0.2.50', body: { email: 'other@example.test', password: 'x' } }), 401, 'other identifiers unaffected');
    const s = [];
    for (let i = 0; i < 11; i++) s.push(await call(port, 'POST', '/api/auth/login', { ip: '192.0.2.99', body: { email: `u${i}@example.test`, password: 'x' } }));
    assert.equal(s[10], 429, 'one IP spraying many emails capped at 10 failures');
  }); } finally { restore(); }
});

test('invalid configuration refuses app creation (fail closed)', () => {
  for (const bad of [{ BASUBASA_RATE_ACCOUNT: '0' }, { BASUBASA_RATE_ACCOUNT: '99999999' }, { BASUBASA_RATE_IP_CEILING: 'lots' }, { BASUBASA_RATE_ACCOUNT: '5000', BASUBASA_RATE_IP_CEILING: '1000' }]) {
    const saved = {}; for (const [k, v] of Object.entries(bad)) { saved[k] = process.env[k]; process.env[k] = v; }
    try { assert.throws(() => require(path.join(B, 'services/rateLimitPolicy')).limits(), /rate limit|BASUBASA_RATE_/); }
    finally { for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v); }
  }
});
