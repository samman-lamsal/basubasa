"use strict";
const {test} = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const {Readable} = require("node:stream");
const {getVerifiedPublicImage} = require("../backend/services/verifiedPublicR2Image");
const {publicR2KeyBinding} = require("../backend/services/publicR2KeyBinding");

const bytes = Buffer.from("synthetic approved image fixture");
const media = {
    id: "ba74af76-e22c-46ab-8d92-bdc86b6fcb3e",
    object_key: "posts/images/ba74af76-e22c-46ab-8d92-bdc86b6fcb3e.webp",
    purpose: "post", media_type: "image", mime_type: "image/webp",
    size_bytes: bytes.length,
    image_scan_sha256: crypto.createHash("sha256").update(bytes).digest("hex")
};
const head = {ETag: '"fixture"', ContentType: "image/webp", ContentLength: bytes.length};
function read(body, overrides = {}) {
    return getVerifiedPublicImage({media, binding: publicR2KeyBinding(media), head,
        r2: {getObject: async () => ({...head, Body: body, ...overrides})}});
}
function safeFailure(error) {
    assert.equal(error.code, "PUBLIC_IMAGE_BYTES_UNAVAILABLE");
    assert.equal(error.message, "Approved public image bytes unavailable");
    return true;
}

test("invalid response metadata destroys unread bodies for every rejected field", async () => {
    for (const override of [
        {ETag: '"changed"'}, {ContentType: "text/html"},
        {ContentLength: bytes.length + 1}, {ContentRange: "bytes 0-3/4"}
    ]) {
        let consumed = false;
        const body = new Readable({read() { consumed = true; this.push(bytes); this.push(null); }});
        await assert.rejects(read(body, override), safeFailure);
        assert.equal(body.destroyed, true);
        assert.equal(consumed, false);
    }
});
test("non-iterable response body is still closed", async () => {
    let closed = false;
    await assert.rejects(read({destroy() { closed = true; }}), safeFailure);
    assert.equal(closed, true);
});
test("interrupted read closes the stream and sanitizes provider diagnostics", async () => {
    const body = new Readable({read() { this.destroy(new Error("synthetic private provider diagnostic")); }});
    await assert.rejects(read(body), safeFailure);
    assert.equal(body.destroyed, true);
});
test("oversized and digest-mismatched streams fail closed and are destroyed", async () => {
    for (const data of [Buffer.concat([bytes, Buffer.from("extra")]), Buffer.alloc(bytes.length)]) {
        const body = Readable.from([data]);
        await assert.rejects(read(body), safeFailure);
        assert.equal(body.destroyed, true);
    }
});
test("throwing cleanup does not expose adapter details or return image bytes", async () => {
    for (const overrides of [{}, {ETag: '"changed"'}]) {
        const body = {
            async *[Symbol.asyncIterator]() { yield bytes; },
            destroy() { throw new Error("synthetic private adapter diagnostic"); }
        };
        await assert.rejects(read(body, overrides), safeFailure);
    }
});
test("valid verified bytes are returned and their source stream is closed", async () => {
    const body = Readable.from([bytes]);
    assert.deepEqual(await read(body), bytes);
    assert.equal(body.destroyed, true);
});
