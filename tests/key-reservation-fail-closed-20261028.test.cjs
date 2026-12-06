"use strict";
// Source-only regression. No DB, no network, and no R2 calls.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");

function loadIsolatedService() {
    const source = path.resolve(__dirname, "../backend/services/holdAwareR2Deletion.js");
    const mod = new Module(source, module);
    mod.filename = source;
    mod.require = (name) => {
        if (name === "node:crypto") return crypto;
        if (name === "./mediaDeletionLeaseProtocol") return { STATES: {}, change() { throw Error("NO_STORAGE_OPERATIONS"); } };
        if (name === "./mediaCleanupStorage") return { validateCleanupTarget() { throw Error("NO_STORAGE_OPERATIONS"); } };
        throw Error("UNEXPECTED_DEPENDENCY: " + name);
    };
    mod._compile(fs.readFileSync(source, "utf8"), source);
    return mod.exports;
}
const service = loadIsolatedService();
const mediaId = crypto.randomUUID();
const otherId = crypto.randomUUID();
const objectKey = `posts/images/${mediaId}.webp`;
const input = Object.freeze({storageProvider:"r2", objectKey, mediaId});

function fixture({owners = [{id:mediaId}], reservations = [{original_media_id:mediaId}], ledgerError = null} = {}) {
    const calls = [];
    const client = {
        async query(sql, args) {
            calls.push({sql, args});
            assert.deepEqual(args, ["r2",objectKey]);
            if (/FROM public\.media_assets\b/.test(sql)) return { rowCount:owners.length, rows:owners };
            if (/FROM public\.basubasa_media_object_key_reservations_v1\b/.test(sql)) {
                if (ledgerError) throw ledgerError;
                return { rowCount:reservations.length, rows:reservations };
            }
            throw Error("UNEXPECTED_SQL");
        }
    };
    return {client, calls};
}

test("valid asset owner AND durable key reservation both required", async () => {
    const {client,calls}=fixture();
    assert.equal(await service.verifyKeyReservation(client,input),true);
    assert.equal(calls.length,2);
});
test("missing asset owner rejects without consulting ledger", async () => {
    const {client,calls}=fixture({owners:[]});
    await assert.rejects(service.verifyKeyReservation(client,input),{code:"STORAGE_KEY_REASSIGNMENT_DETECTED"});
    assert.equal(calls.length,1);
});
test("ambiguous duplicate asset owner rejects", async () => {
    const {client,calls}=fixture({owners:[{id:mediaId},{id:mediaId}]});
    await assert.rejects(service.verifyKeyReservation(client,input),{code:"STORAGE_KEY_REASSIGNMENT_DETECTED"});
    assert.equal(calls.length,1);
});
test("asset owner mismatch rejects", async () => {
    const {client,calls}=fixture({owners:[{id:otherId}]});
    await assert.rejects(service.verifyKeyReservation(client,input),{code:"STORAGE_KEY_REASSIGNMENT_DETECTED"});
    assert.equal(calls.length,1);
});
test("missing reservation rejects rather than returning true", async () => {
    const {client,calls}=fixture({reservations:[]});
    await assert.rejects(service.verifyKeyReservation(client,input),{code:"STORAGE_KEY_REASSIGNMENT_DETECTED"});
    assert.equal(calls.length,2);
});
test("reservation belonging to another media rejects", async () => {
    const {client}=fixture({reservations:[{original_media_id:otherId}]});
    await assert.rejects(service.verifyKeyReservation(client,input),{code:"STORAGE_KEY_REASSIGNMENT_DETECTED"});
});
test("ambiguous duplicate reservation result rejects", async () => {
    const {client}=fixture({reservations:[{original_media_id:mediaId},{original_media_id:mediaId}]});
    await assert.rejects(service.verifyKeyReservation(client,input),{code:"STORAGE_KEY_REASSIGNMENT_DETECTED"});
});
test("missing ledger table SQLSTATE 42P01 rejects rather than succeeding", async () => {
    const error=Object.assign(new Error("missing ledger"),{code:"42P01"});
    const {client}=fixture({ledgerError:error});
    await assert.rejects(service.verifyKeyReservation(client,input),{code:"42P01"});
});
test("invalid input rejected without database queries", async () => {
    const {client,calls}=fixture();
    await assert.rejects(service.verifyKeyReservation(client,{...input,mediaId:"invalid"}),{code:"INVALID_STORAGE_IDENTITY"});
    await assert.rejects(service.verifyKeyReservation(client,{...input,objectKey:" "}),{code:"INVALID_STORAGE_IDENTITY"});
    assert.equal(calls.length,0);
});
test("unexpected database failure propagates and cannot claim verification", async () => {
    const error=Object.assign(new Error("permission denied"),{code:"42501"});
    const {client}=fixture({ledgerError:error});
    await assert.rejects(service.verifyKeyReservation(client,input),{code:"42501"});
});
