"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..", "backend");
const SRC = fs.readFileSync(path.join(ROOT, "services/r2Storage.js"), "utf8");

function probe({existing = []} = {}) {
    const events = [];
    const objects = new Map(existing.map(([bucket, key, value]) => [`${bucket}/${key}`, value]));
    const configText = [
        "R2_ENDPOINT=https://example123.r2.cloudflarestorage.com",
        "R2_ACCESS_KEY_ID=test-access",
        "R2_SECRET_ACCESS_KEY=test-secret",
        "R2_REELS_BUCKET=private-reels",
        "R2_IMAGES_BUCKET=private-images"
    ].join("\n");
    class PutObjectCommand { constructor(input) { this.input = input; } }
    class HeadObjectCommand { constructor(input) { this.input = input; } }
    class GetObjectCommand { constructor(input) { this.input = input; } }
    class S3Client {
        constructor(input) { events.push(["client-created", input.region]); }
        async send(command) {
            if (command instanceof PutObjectCommand) {
                events.push(["put", command.input]);
                // Simulates R2's documented atomic conditional PUT, including
                // two requests racing for the same initially absent object.
                await Promise.resolve();
                const {Bucket, Key, IfNoneMatch, Body} = command.input;
                const storageId = `${Bucket}/${Key}`;
                if (objects.has(storageId)) {
                    const e = new Error("PreconditionFailed");
                    e.name = "PreconditionFailed";
                    e.$metadata = {httpStatusCode: 412};
                    throw e;
                }
                if (IfNoneMatch !== "*") {
                    throw new Error("UNCONDITIONAL_WRITE_BLOCKED_BY_TEST");
                }
                objects.set(storageId, Body);
                return {ETag:'"created-etag"'};
            }
            if (command instanceof HeadObjectCommand) {
                events.push(["head", command.input]);
                return {ContentLength: Buffer.isBuffer(objects.get(`${command.input.Bucket}/${command.input.Key}`)) ? objects.get(`${command.input.Bucket}/${command.input.Key}`).length : 14};
            }
            throw new Error("Unexpected SDK command");
        }
    }
    const fakeFs = {
        readFileSync(file) {
            assert.match(file, /\.env\.r2$/);
            events.push(["config-read"]);
            return configText;
        },
        promises: {
            async stat(filePath) {
                events.push(["file-stat", filePath]);
                return {size: 14, isFile: () => true};
            }
        },
        createReadStream(filePath) {
            events.push(["file-stream", filePath]);
            return {fakeStream: filePath};
        }
    };
    const mod = {exports: {}};
    vm.runInNewContext(SRC, {
        module: mod,
        AbortSignal,
        __dirname: path.join(ROOT, "services"),
        require(name) {
            if (name === "./r2JournaledBufferFence") return require("../backend/services/r2JournaledBufferFence.js");
            if (name === "./r2LegacyWriterFence") return require("../backend/services/r2LegacyWriterFence.js");
            if (name === "node:fs") return fakeFs;
            if (name === "node:path") return path;
            if (name === "@aws-sdk/client-s3") return {S3Client, PutObjectCommand, HeadObjectCommand, GetObjectCommand};
            if (name === "@aws-sdk/s3-request-presigner") return {getSignedUrl: async () => "fake-signed-url"};
            throw new Error(`Unexpected dependency: ${name}`);
        },
        Buffer, URL, Error
    }, {filename: "r2Storage.js"});
    return {r2: mod.exports, events, objects};
}

const image = "posts/images/32d03780-9ee1-4e92-9adc-bb9dd91d58a2.webp";
const reel = "reels/videos/1c622bf3-f7e5-4cec-b8d1-0c50c66df97e.mp4";

test("PutObject uploadBuffer uses atomic If-None-Match star", async () => {
    const p = probe();
    await p.r2.uploadBuffer({kind: "images", key: image, buffer: Buffer.from("image"), contentType: "image/webp"});
    const put = p.events.find(x => x[0] === "put")[1];
    assert.equal(put.IfNoneMatch, "*");
    assert.equal(put.Bucket, "private-images");
    assert.equal(put.ContentLength, 5);
    assert.equal(p.objects.get(`private-images/${image}`).toString(), "image");
});

test("uploadFile also includes atomic create-only condition", async () => {
    const p = probe();
    await p.r2.uploadFile({kind: "reels", key: reel, filePath: "/tmp/file.mp4", contentType: "video/mp4"});
    const put = p.events.find(x => x[0] === "put")[1];
    assert.equal(put.IfNoneMatch, "*");
    assert.equal(put.ContentLength, 14);
    assert.equal(put.Bucket, "private-reels");
    assert.equal(put.Body.fakeStream, "/tmp/file.mp4");
});

test("pre-existing R2 buffer key cannot be overwritten", async () => {
    const p = probe({existing:[["private-images", image, "ORIGINAL"]]});
    await assert.rejects(p.r2.uploadBuffer({kind:"images", key:image, buffer:Buffer.from("NEW"), contentType:"image/webp"}), e => e.name === "PreconditionFailed" && e.$metadata.httpStatusCode === 412);
    assert.equal(p.objects.get(`private-images/${image}`), "ORIGINAL");
});

test("pre-existing R2 file key cannot be overwritten", async () => {
    const p = probe({existing:[["private-reels", reel, "EXISTING-VIDEO"]]});
    await assert.rejects(p.r2.uploadFile({kind:"reels", key:reel, filePath:"/tmp/foreign.mp4", contentType:"video/mp4"}), e => e.$metadata.httpStatusCode === 412);
    assert.equal(p.objects.get(`private-reels/${reel}`), "EXISTING-VIDEO");
});

test("two concurrent uploads of the same R2 key never both succeed", async () => {
    const p = probe();
    const values = [Buffer.from("AAAA"), Buffer.from("BBBB")];
    const results = await Promise.allSettled(values.map(buffer => p.r2.uploadBuffer({kind:"images",key:image,buffer,contentType:"image/webp"})));
    assert.equal(results.filter(x => x.status === "fulfilled").length, 1);
    const reject = results.find(x => x.status === "rejected");
    assert.equal(reject.reason.$metadata.httpStatusCode, 412);
    assert.ok(values.some(buffer => p.objects.get(`private-images/${image}`).equals(buffer)));
    assert.equal(p.events.filter(x => x[0] === "put").length, 2);
});

test("duplicate retry of previously successful upload fails without replacement", async () => {
    const p = probe();
    await p.r2.uploadBuffer({kind:"images", key:image, buffer:Buffer.from("first"), contentType:"image/webp"});
    await assert.rejects(p.r2.uploadBuffer({kind:"images",key:image,buffer:Buffer.from("second"),contentType:"image/webp"}),e=>e.$metadata.httpStatusCode===412);
    assert.equal(p.objects.get(`private-images/${image}`).toString(), "first");
});

test("create-only safety cannot be toggled off through process environment", async () => {
    const previous = process.env.BASUBASA_R2_MIRROR;
    process.env.BASUBASA_R2_MIRROR = "1";
    try {
        const p = probe();
        await p.r2.uploadBuffer({kind:"images", key:image, buffer:Buffer.from("image"),contentType:"image/webp"});
        assert.equal(p.events.find(x => x[0] === "put")[1].IfNoneMatch,"*");
    } finally {
        if (previous === undefined) delete process.env.BASUBASA_R2_MIRROR;
        else process.env.BASUBASA_R2_MIRROR = previous;
    }
});

test("unsafe keys fail before SDK calls and configuration reads", async () => {
    const p=probe();
    await assert.rejects(p.r2.uploadBuffer({kind:"images",key:"../escape",buffer:Buffer.from("A"),contentType:"image/webp"}),/Invalid R2 object key/);
    assert.deepEqual(p.events,[]);
});

test("invalid file metadata refuses write before constructing R2 client", async () => {
    const p=probe();
    await assert.rejects(p.r2.uploadFile({kind:"reels",key:reel,filePath:"/tmp/a",contentType:""}),/Invalid media file/);
    assert.equal(p.events.some(x=>x[0]==="client-created"),false);
});

test("reel-size limit still operates before remote write", async () => {
    const p=probe();
    const source=SRC;
    assert.match(source,/stats\.size\s*>=\s*50_000_000/);
    await p.r2.uploadFile({kind:"reels",key:reel,filePath:"/tmp/a",contentType:"video/mp4"});
    assert.equal(p.events.filter(x=>x[0]==="put").length,1);
});

test("all production AWS PutObject construction is restricted to guarded r2Storage", () => {
    const code = path.join(ROOT);
    const all = [];
    for (const folder of ["services", "routes", "scripts"]) {
        for (const entry of fs.readdirSync(path.join(code,folder))) {
            if (!entry.endsWith(".js")) continue;
            const relative = `${folder}/${entry}`;
            const src = fs.readFileSync(path.join(code,relative),"utf8");
            if (/\bnew\s+PutObjectCommand\s*\(/.test(src)) all.push(relative);
        }
    }
    assert.deepEqual(all,["services/r2Storage.js"]);
    assert.equal((SRC.match(/\bnew\s+PutObjectCommand\s*\(/g)||[]).length,2);
    assert.equal((SRC.match(/IfNoneMatch:\s*"\*"/g)||[]).length,2);
});

test("physical deletion remains blocked before R2 client access",async()=>{
    const p=probe();
    await assert.rejects(p.r2.deleteObject({kind:"images",key:image}), e=>e.code==="MEDIA_LEASE_PROTOCOL_UNACCEPTED");
    assert.deepEqual(p.events,[]);
});

function serviceWrapper(name, dependency, {mirrorEnabled=false}={}) {
    const mod={exports:{}};
    const logs=[];
    vm.runInNewContext(fs.readFileSync(path.join(ROOT,`services/${name}.js`),"utf8"),{
        module:mod,
        require(target) {if(target === "./r2Storage") return dependency;
          if(target === "./r2LegacyWriterFence") return require("../backend/services/r2LegacyWriterFence.js");
          if(target === "./safeErrorLog") return {logError(){}};
          throw Error(`Unexpected import ${target}`);},
        process:{env:{BASUBASA_R2_MIRROR:mirrorEnabled?"1":"0"}},
        console:{warn:(...a)=>logs.push(["warn",...a]),log:(...a)=>logs.push(["log",...a]),error:(...a)=>logs.push(["error",...a])}
    },{filename:name});
    return {service:mod.exports, logs};
}

test("verified cloud-first upload never HEAD-verifies a rejected overwrite", async()=>{
    const p=probe({existing:[["private-images",image,"DO-NOT-REPLACE"]]});
    const handler=serviceWrapper("r2FirstMedia",p.r2).service;
    await assert.rejects(handler.uploadVerified({kind:"images",key:image,filePath:"/tmp/attempt.webp",contentType:"image/webp"}),e=>e.$metadata.httpStatusCode===412);
    assert.equal(p.objects.get(`private-images/${image}`),"DO-NOT-REPLACE");
    assert.equal(p.events.filter(e=>e[0]==="head").length,0);
});

test("successful new cloud-first upload still performs size verification",async()=>{
    const p=probe();
    const handler=serviceWrapper("r2FirstMedia",p.r2).service;
    const result=await handler.uploadVerified({kind:"images",key:image,filePath:"/tmp/new.webp",contentType:"image/webp"});
    assert.equal(result.sizeBytes,14);
    assert.equal(p.events.filter(e=>e[0]==="put").length,1);
    assert.equal(p.events.filter(e=>e[0]==="head").length,1);
});

test("optional mirror is source-fenced even when env enables it; no existing R2 object is touched",async()=>{
    const p=probe({existing:[["private-images",image,"ORIGINAL-MIRROR"]]});
    const handler=serviceWrapper("r2Mirror",p.r2,{mirrorEnabled:true});
    const result=await handler.service({kind:"images",key:image,filePath:"/tmp/mirror.webp",contentType:"image/webp"});
    assert.equal(result,false);
    assert.equal(p.objects.get(`private-images/${image}`),"ORIGINAL-MIRROR");
    assert.equal(p.events.filter(e=>e[0]==="put").length,0);
    assert.equal(p.events.filter(e=>e[0]==="head").length,0);
    assert.equal(p.events.filter(e=>e[0]==="client-created").length,0);
    assert.equal(handler.logs.filter(e=>e[0]==="error").length,0);
});
