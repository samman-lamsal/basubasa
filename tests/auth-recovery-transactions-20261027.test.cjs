'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), vm = require('node:vm'), crypto = require('node:crypto');
const transaction = require('../backend/services/rightsReviewTransaction');
const A = '10000000-0000-4000-8000-000000000001';
const T = '20000000-0000-4000-8000-000000000002';
const token = 'a'.repeat(64), tokenHash = crypto.createHash('sha256').update(token).digest('hex');

// Real installed route + transaction owner, synthetic database only. These
// checks do not establish PostgreSQL locking, SQL privileges or JWT acceptance.
function fixture(route, options = {}) {
    const handlers = {}, calls = [], releases = [], logs = [], emails = [];
    const original = Object.assign(Error('synthetic database failure'), {code:'08006'});
    const rollbackError = Error('synthetic rollback failure');
    let connects = 0, hashes = 0, pending, graceChecks = 0;
    const mail = ['forgot-password','resend-verification'].includes(route);
    const lifecycle = ['reactivate-account','cancel-deletion'].includes(route);
    let state = {used:false, accountChanged:false, sessionsDeleted:false};
    const result = (present, row = {}) => ({rowCount:present ? 1 : 0, rows:present ? [row] : []});
    const client = {async query(sql, args) {
        calls.push({sql,args});
        if (sql === 'ROLLBACK' && options.rollbackFail) throw rollbackError;
        if (sql === options.fail || (options.writeFail && /^UPDATE accounts/.test(sql.trim()))) throw original;
        if (sql === 'BEGIN') { pending = {...state}; return result(true); }
        if (sql === 'ROLLBACK') { pending = null; return result(true); }
        if (sql === 'COMMIT') {
            state = pending; pending = null;
            if (options.lostCommit) throw original; // The server may have committed.
            return result(true);
        }
        if (sql.startsWith('SET LOCAL')) return result(true);
        if (sql.includes('AS within_grace_period')) {
            assert.match(sql,/clock_timestamp\(\)/); graceChecks++;
            return result(true,{within_grace_period:!(options.graceExpired || (options.lateGrace && graceChecks===2))});
        }
        if (sql.includes('COUNT(*) FILTER')) {
            assert.match(sql,/clock_timestamp\(\)/);
            return result(true,{recent:options.throttled ? 1 : 0,daily:options.badThrottle ? null : 1});
        }
        if (sql.trim().startsWith('INSERT INTO')) {
            if(options.insertFail)throw original;
            if(options.suppressedInsert)return result(false);
            if(sql.includes('INTO accounts')) { pending.accountChanged=true; return result(true,{id:A,account_type:'normal',email:'synthetic@example.invalid',status:'active'}); }
            if(sql.includes('INTO email_verification_tokens') || sql.includes('INTO password_reset_tokens')) pending.used=true;
            return result(true);
        }
        if (lifecycle && sql.includes('WHERE email = $1')) {
            if(sql.startsWith('SELECT id'))return result(!options.missing,{id:A});
            assert.match(sql,/FOR UPDATE/);
            return result(true,{id:options.reassigned ? T : A,password_hash:'synthetic-hash',
                status:options.badStatus ? 'suspended' : route==='reactivate-account' ? 'deactivated' : 'pending_deletion',
                email_verified_at:options.unverified ? null : 'synthetic',
                deletion_requested_at:route==='cancel-deletion' || options.pendingDeletion ? '2026-10-20T00:00:00Z' : null});
        }
        if (mail && sql.startsWith('SELECT id FROM accounts')) {
            assert.deepEqual(Array.from(args),[A,'synthetic@example.invalid']);
            assert.match(sql,/email=\$2/);assert.match(sql,/deletion_requested_at IS NULL/);
            assert.match(sql,/deactivated_at IS NULL/);
            return result(!options.ineligible,{id:A});
        }
        if (sql.startsWith('SELECT account_id')) {
            assert.equal(args[0], tokenHash);
            return result(!options.missing, {account_id:A});
        }
        if (sql.startsWith('SELECT id FROM accounts')) {
            assert.equal(args[0],A); return result(true,{id:A});
        }
        if (sql.includes('JOIN accounts a')) {
            assert.deepEqual(Array.from(args),[tokenHash,A]);
            assert.match(sql,/expires_at > clock_timestamp\(\)/);
            assert.match(sql,/deletion_requested_at IS NULL/);
            assert.match(sql,/deactivated_at IS NULL/);
            assert.match(sql,/a.status = 'active'/);
            assert(calls.some(q=>q.sql.startsWith('SELECT id FROM accounts')));
            return result(!state.used && !options.ineligible, {account_id:A, verification_id:T, reset_id:T});
        }
        if (sql.includes('RETURNING id')) {
            assert.deepEqual(Array.from(args),[T,A,tokenHash]);
            assert.match(sql,/used_at IS NULL AND expires_at > clock_timestamp\(\)/);
            if (route === 'reset-password') assert.equal(hashes,1);
            if (options.expiredAtConsume) return result(false);
            pending.used = true; return result(true,{id:T});
        }
        if (sql.trim().startsWith('UPDATE accounts')) {
            if(!lifecycle)assert.equal(pending.used,true); assert.equal(args[0],A);
            if (options.suppressedWrite) return result(false);
            pending.accountChanged = true; return result(true);
        }
        if (sql.trim().startsWith('UPDATE ')) {
            assert.match(sql,/WHERE account_id = \$1/); assert.equal(args[0],A); return result(true);
        }
        if (sql.trim().startsWith('DELETE FROM sessions')) {
            assert.equal(args[0],A); pending.sessionsDeleted = true; return result(true);
        }
        if (sql.startsWith('SELECT id FROM ')) {
            assert.deepEqual(Array.from(args),[T,A,tokenHash]);
            assert.match(sql,/expires_at > clock_timestamp\(\)/);
            assert.equal(pending.accountChanged,true);
            return result(!options.expiredAtEnd,{id:T});
        }
        throw Error('Unexpected SQL in isolated fixture');
    }, release(error) { releases.push(error); }};
    const pool = {async connect() { connects++; if(options.connectFail)throw original; return client; },
        async query(sql,args) {
            assert(mail); assert.equal(args[0],'synthetic@example.invalid');
            assert.match(sql,/WHERE email = \$1/);
            return result(!options.missing,{id:A,email:'synthetic@example.invalid',email_verified_at:null});
        }};
    const router = {post(path,...middleware) { handlers[path] = middleware.at(-1); },get(){}};
    const module = {exports:{}};
    vm.runInNewContext(fs.readFileSync(require.resolve('../backend/routes/auth'),'utf8'), {module,Buffer,require(name) {
        if(name === 'express')return {Router:()=>router};
        if(name === '../db')return pool;
        if(name === 'crypto')return crypto;
        if(name === 'bcrypt')return {hash:async()=>{hashes++;return 'synthetic-hash';},compare:async()=>!options.wrongPassword};
        if(name === '../services/rightsReviewTransaction')return transaction;
        if(name === '../services/commentV2AccountScopedGate')return async(c,ids)=>{assert.equal(c,client);if(route!=='register')assert.deepEqual(Array.from(ids),[A]);};
        if(name === '../services/safeErrorLog')return {logError(...args){logs.push(args);}};
        if(name === '../services/accountWriterTransaction')return ()=>{throw Error('Unrelated writer executed');};
        if(name === '../services/email')return {sendPasswordResetEmail:async(...args)=>emails.push(args),sendVerificationEmail:async(...args)=>emails.push(args)};
        if(name === '../services/emailOutbox')return {queueEnabled:()=>false};
        if(name === '../services/signupChallenge')return {verifySignupChallenge:async()=>true};
        if(['../services/sessionHandlers','../services/accessTokenPolicy','jsonwebtoken'].includes(name))return {};
        if(name === '../middleware/auth' || name === '../middleware/requireSessionBoundMutation')return ()=>{throw Error('Unrelated middleware executed');};
        throw Error('Unexpected import '+name);
    }});
    return {calls,releases,logs,emails,original,rollbackError,handler:handlers['/'+route],get state(){return state;},get connects(){return connects;},
        async invoke(body={token,newPassword:'synthetic-password',email:'synthetic@example.invalid',password:'synthetic-password',accountType:'normal',username:'synthetic'}) {
            const res={statusCode:200,status(code){this.statusCode=code;return this;},json(body){this.body=body;return this;}};
            await handlers['/'+route]({body},res); return res;
        }};
}

test('actual recovery HTTP routes return committed outcomes, generic issuance and no replay',async()=>{
    const express = require('../backend/node_modules/express');
    const app=express();app.use(express.json());
    const fixtures={};
    for(const route of ['register','verify-email','reset-password','forgot-password','resend-verification','reactivate-account','cancel-deletion']){
        const f=fixture(route);fixtures[route]=f;app.post('/api/auth/'+route,f.handler);
    }
    const server=app.listen(0,'127.0.0.1');
    try {
        await new Promise((resolve,reject)=>{server.once('listening',resolve);server.once('error',reject);});
        const url='http://127.0.0.1:'+server.address().port+'/api/auth/';
        const request=async(route,body)=>{
            const r=await fetch(url+route,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
            return {status:r.status,body:await r.json()};
        };
        for(const route of Object.keys(fixtures)){
            const body={token,newPassword:'synthetic-password',password:'synthetic-password',email:'synthetic@example.invalid',accountType:'normal',username:'synthetic'};
            const r=await request(route,body);assert.equal(r.status,route==='register'?201:200,route);
            assert.equal(r.body.success,true);assert.equal(fixtures[route].calls.at(-1).sql,'COMMIT');
            if(['verify-email','reset-password'].includes(route)){
                assert.equal((await request(route,body)).status,400);
                assert.equal(fixtures[route].calls.at(-1).sql,'ROLLBACK');
            }
            assert(!JSON.stringify(r.body).includes(token));
        }
    } finally {
        server.closeAllConnections();await new Promise((resolve,reject)=>server.close(e=>e?reject(e):resolve()));
    }
});

for(const route of ['reactivate-account','cancel-deletion','forgot-password','resend-verification','register']) {
    const mail = ['forgot-password','resend-verification'].includes(route), sends = mail || route==='register';
    test(route+': successful account/token operation commits before response and email',async()=>{
        const f=fixture(route);const r=await f.invoke();assert.equal(r.statusCode,route==='register' ? 201 : 200);
        assert.equal(r.body.success,true);assert.equal(f.calls.at(-1).sql,'COMMIT');assert.deepEqual(f.releases,[null]);
        assert.equal(f.emails.length,sends ? 1 : 0);
        if(!sends)assert.equal(f.state.sessionsDeleted,true);
    });
    test(route+': BEGIN, rollback and uncertain COMMIT failures dispose once without replay',async()=>{
        for(const options of [{fail:'BEGIN'},{lostCommit:true},{...(sends?{insertFail:true}:{writeFail:true}),rollbackFail:true}]) {
            const f=fixture(route,options),r=await f.invoke();
            assert.equal(r.statusCode,mail ? 200 : 500);assert.equal(f.connects,1);assert.equal(f.releases.length,1);
            assert.equal(f.releases[0],options.rollbackFail ? f.rollbackError : f.original);
            assert.equal(f.calls.filter(q=>q.sql==='ROLLBACK').length,options.rollbackFail ? 1 : 0);
            assert.equal(f.emails.length,0);
            assert.equal(f.logs.at(-1).at(-1),f.original);
        }
    });
}

for(const route of ['reactivate-account','cancel-deletion']) {
    test(route+': identity, password, suspension and verification failures cannot reactivate',async()=>{
        for(const option of ['missing','reassigned','wrongPassword','badStatus','unverified',...(route==='reactivate-account'?['pendingDeletion']:['graceExpired','lateGrace'])]){
            const f=fixture(route,{[option]:true});assert((await f.invoke()).statusCode>=400,option);
            assert.equal(f.calls.at(-1).sql,'ROLLBACK');assert.equal(f.state.accountChanged,false);
            assert.equal(f.state.sessionsDeleted,false);assert.deepEqual(f.releases,[null]);
        }
    });
}

for(const route of ['forgot-password','resend-verification']) {
    test(route+': changed email/lifecycle, throttling and missing receipts send no credential',async()=>{
        for(const option of ['missing','ineligible','throttled','badThrottle','suppressedInsert']){
            const f=fixture(route,{[option]:true});const r=await f.invoke();
            assert.equal(r.statusCode,200);assert.equal(r.body.success,true);
            assert.equal(f.emails.length,0);assert.equal(f.state.used,false);
            if(option!=='missing')assert.equal(f.calls.at(-1).sql,'ROLLBACK');
        }
    });
}

test('registration missing account receipt cannot commit or send a verification credential',async()=>{
    const f=fixture('register',{suppressedInsert:true});assert.equal((await f.invoke()).statusCode,500);
    assert.equal(f.calls.at(-1).sql,'ROLLBACK');assert.equal(f.emails.length,0);assert.deepEqual(f.releases,[null]);
});

for(const route of ['verify-email','reset-password']) {
    test(route+': success is atomic, account-bound and consumed token cannot replay',async()=>{
        const f=fixture(route); assert.equal((await f.invoke()).statusCode,200);
        assert.deepEqual(f.state,{used:true,accountChanged:true,sessionsDeleted:route==='reset-password'});
        assert.equal(f.calls.at(-1).sql,'COMMIT'); assert.deepEqual(f.releases,[null]);
        const start=f.calls.length;assert.equal((await f.invoke()).statusCode,400);
        assert.equal(f.calls.at(-1).sql,'ROLLBACK');
        assert(!f.calls.slice(start).some(q=>q.sql.trim().startsWith('UPDATE')));
    });
    for(const option of ['missing','ineligible','expiredAtConsume','expiredAtEnd']) {
        test(route+': '+option+' aborts without committed effects',async()=>{
            const f=fixture(route,{[option]:true}); assert.equal((await f.invoke()).statusCode,400);
            assert.deepEqual(f.state,{used:false,accountChanged:false,sessionsDeleted:false});
            assert.equal(f.calls.at(-1).sql,'ROLLBACK'); assert.equal(f.releases.length,1);
        });
    }
    test(route+': failed BEGIN discards once without rollback',async()=>{
        const f=fixture(route,{fail:'BEGIN'});assert.equal((await f.invoke()).statusCode,500);
        assert.deepEqual(f.calls.map(q=>q.sql),['BEGIN']);assert.deepEqual(f.releases,[f.original]);
    });
    test(route+': failed write and rollback preserve original error and discard once',async()=>{
        const f=fixture(route,{writeFail:true,rollbackFail:true});assert.equal((await f.invoke()).statusCode,500);
        assert.equal(f.calls.filter(q=>q.sql==='ROLLBACK').length,1);
        assert.deepEqual(f.releases,[f.rollbackError]);assert.equal(f.logs.at(-1).at(-1),f.original);
    });
    test(route+': uncertain COMMIT is never rolled back or replayed',async()=>{
        const f=fixture(route,{lostCommit:true});assert.equal((await f.invoke()).statusCode,500);
        assert.equal(f.state.accountChanged,true);assert.equal(f.connects,1);
        assert.equal(f.calls.filter(q=>q.sql==='COMMIT').length,1);
        assert(!f.calls.some(q=>q.sql==='ROLLBACK'));assert.deepEqual(f.releases,[f.original]);
    });
    test(route+': suppressed account update rolls back credential consumption',async()=>{
        const f=fixture(route,{suppressedWrite:true});assert.equal((await f.invoke()).statusCode,500);
        assert.equal(f.state.used,false);assert.equal(f.calls.at(-1).sql,'ROLLBACK');assert.deepEqual(f.releases,[null]);
    });
    test(route+': connection failure has no release or retry',async()=>{
        const f=fixture(route,{connectFail:true});assert.equal((await f.invoke()).statusCode,500);
        assert.equal(f.connects,1);assert.equal(f.calls.length,0);assert.equal(f.releases.length,0);
    });
    test(route+': absent or invalid body cannot acquire a connection',async()=>{
        const f=fixture(route);assert.equal((await f.invoke(null)).statusCode,400);
        assert.equal((await f.invoke({token:'invalid'})).statusCode,400);assert.equal(f.connects,0);
    });
}
