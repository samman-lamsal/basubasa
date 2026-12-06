'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {createApp}=require('../backend/app');
const paths=['login','reactivate-account','cancel-deletion','request-deletion',
    'deactivate-account','change-password'].map(name=>'/api/auth/'+name);
function fixture(environment='production'){
    const mounts=[],limiters=[];
    const app={set(){},disable(){},get(){},use(...args){mounts.push(args);}};
    const express=()=>app;express.json=()=>({kind:'parser'});
    createApp({environment,express,pool:{query(){assert.fail('No database access');}},
        helmet:()=>({}),cors:()=>({}),
        rateLimit:options=>{const limiter={options};limiters.push(limiter);return limiter;},
        loadRoute:name=>name==='storyReports'?{publicRouter:{},moderatorRouter:{}}:{route:name}});
    return {mounts,limiters};
}
test('all six password-check routes share exactly the login limiter instance',()=>{
    const {mounts,limiters}=fixture();
    const login=mounts.find(([path])=>path===paths[0])[1];
    assert.equal(limiters.length,4,'No new independent rate-limit buckets');
    for(const path of paths){
        const found=mounts.filter(([value])=>value===path);
        assert.equal(found.length,1,path);
        assert.strictEqual(found[0][1],login,path);
    }
    assert.equal(login.options.limit,10);
    assert.equal(login.options.windowMs,15*60*1000);
    assert.equal(login.options.skipSuccessfulRequests,true);
    assert.equal(login.options.skip(),false);
});
test('credential admission precedes parsing, authentication and password database handlers',()=>{
    const {mounts}=fixture();
    const parser=mounts.findIndex(([value])=>value?.kind==='parser');
    const router=mounts.findIndex(([path,handler])=>path==='/api/auth' && handler?.route==='auth');
    assert.ok(parser>=0 && router>parser);
    for(const path of paths)assert.ok(mounts.findIndex(([value])=>value===path)<parser,path);
});
test('registration and mail quotas remain independent; revocation is not password-throttled',()=>{
    const {mounts}=fixture();const login=mounts.find(([path])=>path===paths[0])[1];
    assert.deepEqual(mounts.filter(([,handler])=>handler===login).map(([path])=>path),paths);
    for(const path of ['/api/auth/register','/api/auth/resend-verification','/api/auth/forgot-password'])
        assert.notStrictEqual(mounts.find(([value])=>value===path)[1],login);
});
test('only the existing explicit test environment bypasses credential admission',()=>{
    for(const environment of ['production','staging','development','test']){
        const {mounts}=fixture(environment);
        const login=mounts.find(([path])=>path===paths[0])[1];
        assert.equal(login.options.skip(),environment==='test');
    }
});
