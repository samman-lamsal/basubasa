"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.join(__dirname, "..", "backend");
const file = (p) => fs.readFileSync(path.join(root, p), "utf8");

function r2FirstMediaProbe({size = 18} = {}) {
    const calls = [];
    const mockR2 = {
        uploadFile: async args => { calls.push(["uploadFile",args]); return {sizeBytes:size}; },
        headObject: async args => { calls.push(["headObject",args]); return {ContentLength:size}; },
        deleteObject: async args => { calls.push(["deleteObject",args]); throw Error("UNSAFE_REMOTE_DELETE"); }
    };
    const mod = {exports:{}};
    vm.runInNewContext(file("services/r2FirstMedia.js"),{
        module:mod,
        require(name) {
            if (name === "./r2Storage") return mockR2;
            if (name === "./r2LegacyWriterFence") return require("../backend/services/r2LegacyWriterFence.js");
            if (name === "../db") throw Error("Unsafe database count queried by orphan cleanup");
            throw Error("Unexpected require "+name);
        },
        console:{warn:(...msg) => calls.push(["warning", ...msg])},
        Error
    },{filename:"r2FirstMedia.js"});
    return {service:mod.exports, calls};
}

function r2LowLevelProbe() {
    const calls=[];
    const mod={exports:{}};
    // The SDK and credential file are stubbed, so any network, config or
    // AWS DeleteObject command setup is a test failure.
    const sdk={
        S3Client:class { constructor(){calls.push("client-constructed")} send(){calls.push("aws-send");throw Error("AWS_IO_FORBIDDEN")} },
        PutObjectCommand:class {}, HeadObjectCommand:class {}, GetObjectCommand:class {}
    };
    const fakeFs={readFileSync(){calls.push("read-config");throw Error("SECRET_FILE_IO_FORBIDDEN")}};
    vm.runInNewContext(file("services/r2Storage.js"),{
        module:mod,
        require(name){
            if(name==="./r2JournaledBufferFence") return require("../backend/services/r2JournaledBufferFence.js");
            if(name==="./r2LegacyWriterFence") return require("../backend/services/r2LegacyWriterFence.js");
            if(name==="node:fs") return fakeFs;
            if(name==="node:path") return path;
            if(name==="@aws-sdk/client-s3") return sdk;
            if(name==="@aws-sdk/s3-request-presigner") return {getSignedUrl(){throw Error("SIGNED_URL_UNEXPECTED")}};
            throw Error("Unexpected dependency "+name);
        },
        __dirname:path.join(root,"services"),
        URL,
        Error
    },{filename:"r2Storage.js"});
    return {service:mod.exports,calls};
}

const orphan = Object.freeze({mediaId:"d72c2a99-f559-4ce4-8b38-4c91bbfb0c66",kind:"images",key:"posts/images/d72c2a99-f559-4ce4-8b38-4c91bbfb0c66.webp"});

test("alternate failed-upload cleanup explicitly defers private orphan removal",async()=>{
    const p=r2FirstMediaProbe();
    assert.equal(await p.service.cleanupUnreferenced([orphan]),"DEFERRED_PHYSICAL_DELETE_LEASE_REQUIRED");
    assert.equal(p.calls.filter(c=>c[0]==="warning").length,1);
});

test("alternate cleanup cannot access DB or R2 regardless of media IDs",async()=>{
    const p=r2FirstMediaProbe();
    await p.service.cleanupUnreferenced([orphan,{mediaId:orphan.mediaId,kind:"reels",key:"reels/thumbnails/example.webp"}]);
    assert.equal(p.calls.filter(c=>c[0]!=="warning").length,0);
});

test("empty or missing cleanup input is a no-op without storage I/O",async()=>{
    const p=r2FirstMediaProbe();
    assert.equal(await p.service.cleanupUnreferenced([]),undefined);
    assert.equal(await p.service.cleanupUnreferenced(),undefined);
    assert.deepEqual(p.calls,[]);
});

test("review fence does not prevent ordinary upload plus size verification",async()=>{
    const p=r2FirstMediaProbe();
    const result=await p.service.uploadVerified({kind:"images",key:orphan.key,filePath:"/fake/upload.webp",contentType:"image/webp"});
    assert.equal(result.sizeBytes,18);
    assert.deepEqual(p.calls.map(c=>c[0]),["uploadFile","headObject"]);
});

test("direct R2 delete is blocked before configuration, SDK or network operations",async()=>{
    const p=r2LowLevelProbe();
    await assert.rejects(p.service.deleteObject({kind:"images",key:orphan.key}),e=>e?.code==="MEDIA_LEASE_PROTOCOL_UNACCEPTED");
    assert.equal(p.calls.length,0);
});

test("invalid or absent direct deletion targets cannot bypass source-level fence",async()=>{
    const p=r2LowLevelProbe();
    await assert.rejects(p.service.deleteObject({}),e=>e?.code==="MEDIA_LEASE_PROTOCOL_UNACCEPTED");
    await assert.rejects(p.service.deleteObject(),e=>e?.code==="MEDIA_LEASE_PROTOCOL_UNACCEPTED");
    assert.equal(p.calls.length,0);
});

test("low-level R2 module cannot construct a DeleteObjectCommand",()=>{
    const source=file("services/r2Storage.js");
    assert.doesNotMatch(source,/DeleteObjectCommand/);
    assert.match(source,/MEDIA_LEASE_PROTOCOL_UNACCEPTED/);
});

test("all production direct R2 delete invocation sites are statically inventoried",()=>{
    const production= [
        "services/r2FirstMedia.js",
        "services/mediaCleanupObjectRemover.js",
        "services/r2Storage.js",
        "services/reelAudioPrivateRendition.js",
        "routes/media.js", "routes/reels.js", "routes/storyVideoUploads.js"
    ];
    const matches=[];
    for (const f of production) if(/\br2\.deleteObject\s*\(/.test(file(f))) matches.push(f);
    assert.deepEqual(matches,["services/mediaCleanupObjectRemover.js"]);
    assert.match(file("services/mediaCleanupObjectRemover.js"),/MEDIA_LEASE_PROTOCOL_UNACCEPTED/);
    // Dead code in the old remover is unreachable behind its unconditional throw.
});
