"use strict";
// Basubasa WSL disposable socialapp_test only; destructive to synthetic test rows.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const path = require("node:path");
const { Pool } = require("pg");
require("dotenv").config({ path: path.join(__dirname, "..", ".env.test"), override: true });
assert.equal(process.env.NODE_ENV, "test");
assert.equal(process.env.DB_NAME, "socialapp_test");
assert.equal(process.env.DB_HOST, "/var/run/postgresql");
assert.equal(process.env.DB_USER, "samman");
const pool = new Pool({ host: "/var/run/postgresql", user: "samman", database: "socialapp_test" });
const BASE="http://127.0.0.1:3001";
async function api(route,method="GET",data,token) {
    const headers={};
    if (token) headers.Authorization=`Bearer ${token}`;
    if (data!==undefined) headers["Content-Type"]="application/json";
    const response=await fetch(BASE+route,{method,headers,...(data===undefined?{}:{body:JSON.stringify(data)})});
    const body=await response.json().catch(()=>null);
    return {code:response.status,body};
}
function expect(r,code){assert.equal(r.code,code,`Expected ${code}, got ${r.code}: ${JSON.stringify(r.body)}`);}
async function make(label){
    const username=label+crypto.randomBytes(5).toString("hex");
    const email=username+"@basubasa.invalid";
    const password="BasubasaPrivacyTest123!";
    const register=await api("/api/auth/register","POST",{accountType:"normal",username,displayName:label,email,password});
    expect(register,201);
    const id=register.body.account.id;
    assert.equal((await pool.query(`UPDATE accounts SET email_verified_at = NOW() WHERE id=$1`,[id])).rowCount,1);
    const login=await api("/api/auth/login","POST",{email,password});
    expect(login,200);
    return {id,username,token:login.body.accessToken};
}
test("follow-request foundation: private request, approval, rejection, blocking and public follow",async()=>{
    assert.equal((await pool.query("SELECT current_database() AS name")).rows[0].name,"socialapp_test");
    await pool.query("TRUNCATE TABLE accounts CASCADE");
    try {
        const alice=await make("alprivacy");
        const bob=await make("boprivacy");
        const charlie=await make("chprivacy");
        const bPriv=await api("/api/account-settings/privacy","GET",undefined,bob.token);
        expect(bPriv,200);
        assert.equal(bPriv.body.isPrivate,false);
        assert.equal(bPriv.body.privateModeAvailable,false);
        expect(await api("/api/account-settings/privacy","PATCH",{isPrivate:true},bob.token),409);
        // Simulate private mode only inside disposable test DB; application switch stays disabled.
        await pool.query("UPDATE normal_profiles SET is_private=TRUE WHERE account_id=$1",[bob.id]);
        const req=await api(`/api/follows/${bob.id}`,"POST",{},alice.token);
        expect(req,200);
        assert.equal(req.body.requested,true);
        assert.equal(req.body.following,false);
        const status=await api(`/api/follows/${bob.id}/status`,"GET",undefined,alice.token);
        expect(status,200);
        assert.equal(status.body.requested,true);
        assert.equal(status.body.following,false);
        const counts=await api(`/api/follows/${bob.id}/counts`);
        expect(counts,200);
        assert.equal(counts.body.followers,0);
        const bobInbox=await api("/api/follows/requests/incoming","GET",undefined,bob.token);
        expect(bobInbox,200);
        assert.equal(bobInbox.body.requests.length,1);
        assert.equal(bobInbox.body.requests[0].accountId,alice.id);
        const aliceInbox=await api("/api/follows/requests/incoming","GET",undefined,alice.token);
        expect(aliceInbox,200);
        assert.equal(aliceInbox.body.requests.length,0);
        expect(await api(`/api/follows/requests/${alice.id}/accept`,"POST",{},charlie.token),404);
        const approved=await api(`/api/follows/requests/${alice.id}/accept`,"POST",{},bob.token);
        expect(approved,200);
        assert.equal(approved.body.following,true);
        const approvedState=await api(`/api/follows/${bob.id}/status`,"GET",undefined,alice.token);
        expect(approvedState,200);
        assert.equal(approvedState.body.following,true);
        assert.equal(approvedState.body.requested,false);
        expect(await api(`/api/follows/${bob.id}`,"DELETE",undefined,alice.token),200);
        expect(await api(`/api/follows/${bob.id}`,"POST",{},alice.token),200);
        const rejected=await api(`/api/follows/requests/${alice.id}`,"DELETE",undefined,bob.token);
        expect(rejected,200);
        assert.equal(rejected.body.removed,true);
        const reStatus=await api(`/api/follows/${bob.id}/status`,"GET",undefined,alice.token);
        expect(reStatus,200);
        assert.equal(reStatus.body.requested,false);
        expect(await api(`/api/follows/${bob.id}`,"POST",{},alice.token),200);
        expect(await api(`/api/follows/${bob.id}`,"DELETE",undefined,alice.token),200);
        expect(await api(`/api/follows/${bob.id}`,"POST",{},alice.token),200);
        expect(await api("/api/blocks","POST",{accountId:bob.id},alice.token),200);
        const gone=await api("/api/follows/requests/incoming","GET",undefined,bob.token);
        expect(gone,200);
        assert.equal(gone.body.requests.length,0);
        expect(await api(`/api/follows/${bob.id}`,"POST",{},alice.token),403);
        const normal=await api(`/api/follows/${alice.id}`,"POST",{},charlie.token);
        expect(normal,200);
        assert.equal(normal.body.following,true);
        assert.equal(normal.body.requested,false);
        const publicCounts=await api(`/api/follows/${alice.id}/counts`);
        expect(publicCounts,200);
        assert.equal(publicCounts.body.followers,1);
        console.log("PRIVATE FOLLOW REQUEST, AUTHORIZATION, CANCEL, ACCEPT, REJECT, BLOCK: PASSED");
        console.log("PUBLIC ACCOUNT FOLLOW REGRESSION: PASSED");
        console.log("PRIVATE-MODE ENABLE SWITCH REMAINS DISABLED: VERIFIED");
    } finally {
        await pool.query("TRUNCATE TABLE accounts CASCADE");
        await pool.end();
    }
});
