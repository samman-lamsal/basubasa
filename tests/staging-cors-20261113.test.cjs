'use strict';
// D26: private-staging frontend CORS origins (real createApp + real cors middleware over real HTTP; DB never queried).
const test = require('node:test'), assert = require('node:assert/strict'), http = require('node:http');
const pool = {query: async () => { throw Error('DB_NOT_EXPECTED'); }, connect: async () => { throw Error('DB_NOT_EXPECTED'); }};
function app(environment, origins) {
  const prev = process.env.BASUBASA_STAGING_FRONTEND_ORIGINS;
  if (origins === undefined) delete process.env.BASUBASA_STAGING_FRONTEND_ORIGINS; else process.env.BASUBASA_STAGING_FRONTEND_ORIGINS = origins;
  const express = require('../backend/node_modules/express');
  const loadRoute = name => name === 'storyReports' ? {publicRouter: express.Router(), moderatorRouter: express.Router()} : express.Router();
  try { return require('../backend/app').createApp({pool, environment, loadRoute}); }
  finally { if (prev === undefined) delete process.env.BASUBASA_STAGING_FRONTEND_ORIGINS; else process.env.BASUBASA_STAGING_FRONTEND_ORIGINS = prev; }
}
async function get(a, origin) {
  const s = a.listen(0, '127.0.0.1'); await new Promise(r => s.once('listening', r));
  try {
    return await new Promise((resolve, reject) => {
      const req = http.request({host: '127.0.0.1', port: s.address().port, path: '/api/health/live', method: 'GET', headers: {Origin: origin}},
        res => { res.resume(); res.on('end', () => resolve({status: res.statusCode, acao: res.headers['access-control-allow-origin'] || null})); });
      req.on('error', reject); req.end();
    });
  } finally { s.close(); }
}
test('staging accepts exactly the configured https frontend origin', async () => {
  const r = await get(app('staging', 'https://app.staging.basubasa.example'), 'https://app.staging.basubasa.example');
  assert.equal(r.status, 200); assert.equal(r.acao, 'https://app.staging.basubasa.example');
});
test('staging refuses an origin that is not configured', async () => {
  const r = await get(app('staging', 'https://app.staging.basubasa.example'), 'https://evil.example');
  assert.notEqual(r.acao, 'https://evil.example'); assert.notEqual(r.status, 200);
});
test('production ignores the staging variable entirely', async () => {
  const r = await get(app('production', 'https://app.staging.basubasa.example'), 'https://app.staging.basubasa.example');
  assert.notEqual(r.acao, 'https://app.staging.basubasa.example');
  const ok = await get(app('production'), 'https://basubasa.com'); assert.equal(ok.acao, 'https://basubasa.com');
});
test('malformed staging origins refuse app creation (http, wildcard, path)', () => {
  for (const bad of ['http://app.staging.example', '*', 'https://app.example/path', 'https://*.example.com'])
    assert.throws(() => app('staging', bad), /BASUBASA_STAGING_FRONTEND_ORIGINS/, bad);
});
