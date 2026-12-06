"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const backend = path.resolve(__dirname, "../backend");
const { STATES, change } = require(path.join(backend, "services/mediaDeletionLeaseProtocol"));
const token = "ea812b64-22e1-499b-8f14-3fe3f1c4e723";
const other = "3f7a16cf-cf4e-4a0a-bbaa-537602764ffe";
const sealed = Object.freeze({state: STATES.SEALED, token: null, objectKey: "private/test.webp"});
const time = 1792200000000;
const deleting = change(sealed, "BEGIN_DELETE", {token, now: time});

function rejection(call) {
    assert.throws(call, error => error?.code === "MEDIA_DELETE_LEASE_REJECTED");
}

test("lease contract begins only from sealed, with unique UUID token", () => {
    assert.equal(deleting.state, STATES.DELETING);
    assert.equal(deleting.token, token);
    assert.equal(sealed.state, STATES.SEALED);
    assert.equal(sealed.token, null);
    assert.equal(Object.isFrozen(deleting), true);
});

test("lease contract rejects absent, malformed or reused claim token", () => {
    rejection(() => change(sealed, "BEGIN_DELETE", {now: time}));
    rejection(() => change(sealed, "BEGIN_DELETE", {token:"wrong",now:time}));
    rejection(() => change(deleting, "BEGIN_DELETE", {token:other,now:time}));
});

test("deleted state requires matching claim token AND independently verified absence", () => {
    rejection(() => change(deleting, "MARK_DELETED", {token:other,now:time+1,objectAbsentVerified:true}));
    rejection(() => change(deleting, "MARK_DELETED", {token,now:time+1}));
    const done = change(deleting, "MARK_DELETED", {token,now:time+1,objectAbsentVerified:true});
    assert.equal(done.state, STATES.DELETED);
    assert.equal(done.token, null);
    rejection(() => change(done, "BEGIN_DELETE", {token:other,now:time+2}));
});

test("unknown COMMIT outcome is uncertain, never treated as intact quarantine", () => {
    const result = change(deleting, "RECOVER_AMBIGUOUS", {token,now:time+3});
    assert.equal(result.state, STATES.UNCERTAIN);
    assert.equal(result.token, null);
    rejection(() => change(result, "BEGIN_DELETE", {token:other,now:time+4}));
    rejection(() => change(result, "MARK_DELETED", {token,now:time+4,objectAbsentVerified:true}));
});

test("storage failure moves to uncertain, not pre-I/O quarantine", () => {
    const result = change(deleting, "DELETE_IO_FAILED", {token,now:time+5});
    assert.equal(result.state, STATES.UNCERTAIN);
    rejection(() => change(result, "BEGIN_DELETE", {token,now:time+6}));
});

test("no timeout alone can authorize deletion, attachment or lease reset", () => {
    rejection(() => change(deleting, "EXPIRE", {token,now:time+3600000}));
    rejection(() => change(sealed, "MARK_DELETED", {token,now:time+3600000,objectAbsentVerified:true}));
    rejection(() => change(deleting, "RETURN_TO_READY", {token,now:time+3600000}));
    rejection(() => change(deleting, "RECOVER_AMBIGUOUS", {token:other,now:time+3600000}));
    rejection(() => change(deleting, "RECOVER_AMBIGUOUS", {token,now:NaN}));
});

function loadRemover() {
    const file = fs.readFileSync(path.join(backend,"services/mediaCleanupObjectRemover.js"),"utf8");
    let fsCalls = 0;
    let cloudCalls = 0;
    const deps = {
        "node:fs/promises": {realpath:()=>{fsCalls++;throw new Error("FS_CALLED");}},
        "node:path": path,
        "./r2Storage": {headObject:()=>{cloudCalls++;throw Error("R2_CALLED");},deleteObject:()=>{cloudCalls++;throw Error("R2_CALLED");}},
        "./localMediaReviewIntegrity": async()=>{},
        "./mediaCleanupStorage": {validateCleanupTarget:()=>({provider:"r2",key:"private/test.webp",sizeBytes:3,bucketKind:"images"})}
    };
    const mod = {exports:{}};
    vm.runInNewContext(file,{
        module:mod,require(name){if(!(name in deps)) throw Error("Unexpected dependency " + name);return deps[name]},
        process:{env:{BASUBASA_MEDIA_CLEANUP_PHYSICAL_DELETE:"1",BASUBASA_MEDIA_CLEANUP_LOCAL_DELETE:"1"}},
        Error
    },{filename:"mediaCleanupObjectRemover.js"});
    return {remove:mod.exports.removeStoredObject,io:()=>fsCalls+cloudCalls};
}

test("real legacy object remover remains unavailable even with both execution env flags", async() => {
    const ctx = loadRemover();
    await assert.rejects(ctx.remove({storage_provider:"r2",object_key:"private/test.webp"}), e=> e?.code === "MEDIA_LEASE_PROTOCOL_UNACCEPTED");
    assert.equal(ctx.io(),0);
});

test("real legacy local removal is also blocked before any filesystem I/O", async() => {
    const ctx=loadRemover();
    await assert.rejects(ctx.remove({storage_provider:"local"}), e=>e?.code==="MEDIA_LEASE_PROTOCOL_UNACCEPTED");
    assert.equal(ctx.io(),0);
});

test("both legacy cleanup workers obtain storage deletion only via shared gated remover", () => {
    for (const n of ["scripts/mediaCleanupDeleteWorker.js","scripts/accountMediaDeletionWorker.js"]) {
        const s=fs.readFileSync(path.join(backend,n),"utf8");
        assert.match(s,/require\(["']\.\.\/services\/mediaCleanupObjectRemover["']\)/);
        assert.match(s,/await removeStoredObject\(/);
        assert.doesNotMatch(s, /\.deleteObject\s*\(|fs\.unlink\s*\(/);
    }
});

test("schema proposal is staged outside executable migrations and has no role grants", () => {
    const p=path.resolve(__dirname,"../review_proposals/20261017_media_deletion_seal_lease_REVIEW_ONLY.sql");
    const s=fs.readFileSync(p,"utf8");
    assert.match(s,/REVIEW-ONLY PROPOSAL/);
    assert.match(s,/UNIQUE \(storage_provider, object_key\)/);
    assert.match(s,/CHECK \(\(state = 'deleting'\) = \(token IS NOT NULL\)\)/);
    assert.match(s,/CHECK \(\(state = 'deleted'\) = \(deleted_at IS NOT NULL\)\)/);
    assert.doesNotMatch(s,/^\s*GRANT\s+/im);
    assert.doesNotMatch(s,/DROP\s+TABLE/im);
});

function loadLegacyWorker(name) {
    const calls = [];
    const discarded = [];
    let ioAttempts = 0;
    const id = "11111111-2222-4333-8444-555555555555";
    const media = {id,deleted_at:new Date("2026-01-01"),storage_provider:"r2",object_key:"private/test.webp",media_type:"image",mime_type:"image/webp",size_bytes:3};
    const queue = {media_id:id,state:"tombstoned",attempt_count:0,next_retry_at:null,
        storage_provider_snapshot:"r2",object_key_snapshot:"private/test.webp",
        media_type_snapshot:"image",mime_type_snapshot:"image/webp",size_bytes_snapshot:3};
    const accountJob = {media_id:id,state:"pending",storage_provider:"r2",object_key:"private/test.webp",media_type:"image",mime_type:"image/webp",size_bytes:3};
    const dbClient = {
        async query(sql) {
            calls.push(sql);
            if (sql.includes("FROM media_assets") && sql.includes("FOR UPDATE")) return {rowCount:1,rows:[media]};
            if (sql.includes("FROM basubasa_media_cleanup_queue") && sql.includes("FOR UPDATE")) return {rowCount:1,rows:[queue]};
            if (sql.includes("FROM basubasa_account_media_delete_jobs") && sql.includes("FOR UPDATE")) return {rowCount:1,rows:[accountJob]};
            if (sql.includes("AS object_owners")) return {rowCount:1,rows:[{object_owners:1}]};
            if (sql.includes("FROM media_assets") && sql.includes("COUNT(*)")) return {rowCount:1,rows:[{n:0}]};
            if (sql === "BEGIN" || sql === "ROLLBACK" || sql.startsWith("SET LOCAL")) return {rowCount:0,rows:[]};
            throw Error("Unexpected database write/query: " + sql.slice(0,70));
        },
        release(error){discarded.push(error);}
    };
    const deps = {
        dotenv:{config(){}},
        "../db":{connect:async()=>dbClient},
        "../services/mediaWriterCoordination":async()=>()=>{},
        "../services/identitySchemaReadiness":{IDENTITY_SCHEMA_READY:false,IDENTITY_WRITERS_READY:false},
        "../services/mediaCleanupStorage":{validateCleanupTarget:()=>({provider:"r2",key:"private/test.webp",sizeBytes:3})},
        "../services/mediaCleanupObjectRemover":{removeStoredObject:async()=>{
            ioAttempts++;
            const e=Error("LeaseNotAccepted");
            e.code="MEDIA_LEASE_PROTOCOL_UNACCEPTED";
            throw e;
        }},
        "node:assert/strict":assert
    };
    const mod={exports:{}};
    vm.runInNewContext(fs.readFileSync(path.join(backend,name),"utf8"),{
        module:mod,require(x){if(!(x in deps))throw Error("unexpected dependency: "+x);return deps[x]},
        process:{argv:["node",name,"--execute"],env:{}},console:{log(){},error(){}},
        Date,Buffer,Error
    },{filename:name});
    return {run:()=> name.includes("accountMedia") ? mod.exports.one(id,true) : mod.exports.processOne(id),calls,discarded,ioAttempts:()=>ioAttempts};
}

for (const script of ["scripts/mediaCleanupDeleteWorker.js","scripts/accountMediaDeletionWorker.js"]) {
    test(script+": lease prohibition defers without scheduling a retry or committing", async()=>{
        const w=loadLegacyWorker(script);
        assert.equal(await w.run(),"DEFERRED_PHYSICAL_DELETE_LEASE_REQUIRED");
        assert.equal(w.ioAttempts(),1);
        assert.equal(w.calls.at(-1),"ROLLBACK");
        assert.ok(!w.calls.some(s=>s==="COMMIT"));
        assert.ok(!w.calls.some(s=>s.trimStart().startsWith("UPDATE")));
        assert.equal(w.discarded.length,1);
        assert.equal(w.discarded[0],undefined);
    });
}
