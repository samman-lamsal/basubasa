'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const guard = require('../backend/middleware/privateApiResponse');
const {createApp} = require('../backend/app');

for (const method of ['GET', 'HEAD', 'POST', 'PATCH', 'DELETE', 'OPTIONS']) {
    test(`${method}: cache protection requires no identity or database access`, () => {
        const headers = new Map([['Vary', 'Origin']]);
        let called = 0;
        const req = {method};
        Object.defineProperty(req, 'user', {get() {throw Error('Identity must not be read');}});
        const res = {set(name, value) {headers.set(name, value); return this;}};
        guard(req, res, () => called++);
        assert.equal(headers.get('Cache-Control'), 'private, no-store');
        assert.equal(headers.get('Vary'), 'Origin');
        assert.equal(called, 1);
    });
}

test('cache guard runs before CORS, limiters, parser, health and all API routers', () => {
    const events = [];
    const app = {set() {}, disable() {}, use(...args) {events.push(args);},
        get(...args) {events.push(args);}};
    const express = () => app;
    express.json = () => ({kind: 'parser'});
    createApp({environment: 'production', express,
        pool: {query() {throw Error('No database calls allowed');}},
        helmet: () => ({kind: 'helmet'}), cors: () => ({kind: 'cors'}),
        rateLimit: () => ({kind: 'limiter'}),
        loadRoute: name => name === 'storyReports'
            ? {publicRouter: {kind: 'route'}, moderatorRouter: {kind: 'route'}}
            : {kind: 'route'}});
    const index = events.findIndex(args => args[0] === '/api' && args[1] === guard);
    assert.ok(index >= 0);
    assert.equal(events.filter(args => args.includes(guard)).length, 1);
    for (let i = 0; i < events.length; i++) {
        if (events[i].some(value => ['cors', 'limiter', 'parser', 'route'].includes(value?.kind))
            || events[i][0] === '/api/health') assert.ok(index < i);
    }
});
